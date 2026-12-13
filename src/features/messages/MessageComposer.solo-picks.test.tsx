// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  act,
  fireEvent,
  screen,
  within,
  waitFor,
} from "@testing-library/react";
import type { Contribution } from "../../plugins/contributions";
import type {
  ComposerTool,
  InlineRenderer,
  LinkPreviewRenderer,
} from "../conversation/contracts";
import type { Outbox } from "../relay/outbox";
import { createMessages } from "../relay/messages";
import type { Agents, Models } from "../agents/service";
import type { MessageComposerProps } from "./MessageComposer";
import type { RelaySession } from "../relay/session";
import { readView, writeView } from "../../shared/view-state";
import * as composerForward from "./ComposerForward";
import * as modelStorage from "./solo-model-picks-storage";
import {
  first,
  second,
  resourceOwner,
  choicesLoaded,
  setOnComposerCommit,
  setComposerStrictMode,
  mount,
  type uploadDescriptor,
  deferred,
  attachmentFile,
  attachByPaste,
  sessionAgents,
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

function soloModelPreferenceHarness(
  agents: Agents = sessionAgents("channel", [
    {
      id: "fast",
      label: "Fast",
      efforts: [
        { id: "low", label: "Low" },
        { id: "high", label: "High" },
      ],
    },
    {
      id: "deep",
      label: "Deep",
      efforts: [
        { id: "low", label: "Low" },
        { id: "high", label: "High" },
      ],
    },
  ]),
) {
  const options = {
    soloConversation: true,
    ownSoloConversation: true,
    chatPresentation: true,
    requireMention: true,
  };
  const mountChat = (
    channelId = "channel",
    extra: Partial<MessageComposerProps> = {},
  ) => {
    const channel = {
      id: channelId,
      channelType: "solo" as const,
      members: [first.pubkey, second.pubkey],
    };
    const channels = [channel, { ...channel, id: "other-chat" }];
    const channelList = { status: "ready" as const, channels };
    const composer = mount(
      { ...options, channelId, ...extra },
      undefined,
      undefined,
      agents,
    );
    composer.setLibrary([
      { pubkey: first.pubkey, name: "Honey" },
      { pubkey: second.pubkey, name: "Honey" },
    ]);
    composer.setProfiles(
      new Map([
        [first.pubkey, { name: "Honey", isAgent: true }],
        [second.pubkey, { name: "Honey", isAgent: true }],
      ]),
    );
    Object.assign(composer.session, {
      channels: {
        ...composer.session.channels,
        list: () => channelList,
      },
      channelWrites: {
        refreshMembership: vi.fn(async () => channel),
        addAgents: vi.fn(async () => {}),
      },
    });
    return composer;
  };
  const write = async (
    composer: ReturnType<typeof mount>,
    text: string,
    recipient = "First Honey",
  ) => {
    await composer.user.type(composer.input(), text);
    await composer.user.click(screen.getByRole("button", { name: recipient }));
  };
  const openPicker = async (composer: ReturnType<typeof mount>) =>
    composer.user.click(
      await screen.findByRole("button", { name: /Model.*effort/ }),
    );
  const modelButton = () =>
    screen.getByRole("button", { name: "Model for Honey in this chat" });
  const send = async (composer: ReturnType<typeof mount>) => {
    await composer.user.keyboard("{Escape}");
    await composer.user.click(
      screen.getByRole("button", { name: "Send message" }),
    );
  };
  return { mountChat, write, openPicker, modelButton, send };
}

it.each(["different", "same"])(
  "keeps pending Solo edits from two composers for %s agents and orders a later reset",
  async (target) => {
    const gate = deferred<void>();
    let tail: Promise<unknown> = gate.promise;
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: (_name: string, run: () => unknown) => {
          const result = tail.then(run);
          tail = result.catch(() => {});
          return result;
        },
      },
    });
    const agents = sessionAgents(
      "channel",
      [
        { id: "fast", label: "Fast", efforts: [] },
        { id: "deep", label: "Deep", efforts: [] },
      ],
      [first.pubkey, second.pubkey],
    );
    const { mountChat } = soloModelPreferenceHarness(agents);
    const one = mountChat();
    // Composers on one draft address the same agents, so a reset from either
    // covers both. Different agents need the second composer's own draft.
    const two =
      target === "same"
        ? mountChat()
        : mountChat("channel", { threadRootId: "root" });
    const choose = async (
      h: ReturnType<typeof mount>,
      recipient: string,
      select = true,
    ) => {
      if (select)
        await h.user.click(
          within(h.container).getByRole("button", { name: recipient }),
        );
      await h.user.click(
        within(h.container).getByRole("button", { name: /Model.*effort/ }),
      );
      const model = screen
        .getAllByRole("button", { name: "Model for Honey in this chat" })
        .at(recipient === "First Honey" ? 0 : -1);
      if (!model) throw new Error("Missing addressed model control");
      await h.user.click(model);
      await h.user.click(
        await screen.findByRole("menuitemradio", { name: "Deep" }),
      );
      await h.user.keyboard("{Escape}");
    };
    try {
      await choose(one, "First Honey");
      await choose(
        two,
        target === "same" ? "First Honey" : "Second Honey",
        target !== "same",
      );
      expect(readView("scope", "solo:model-picks:channel", null)).toBeNull();
      await one.user.click(
        within(one.container).getByRole("button", { name: /Model.*effort/ }),
      );
      await one.user.click(
        screen.getByRole("button", { name: "Reset model and effort" }),
      );
    } finally {
      await act(async () => {
        gate.resolve();
        await tail;
      });
    }
    expect(readView("scope", "solo:model-picks:channel", null)).toEqual(
      target === "same"
        ? {}
        : {
            [second.pubkey]: { model: "deep", type: "test/agent" },
          },
    );
  },
);

it("keeps a peer's newer Solo snapshot when an earlier save completes", async () => {
  const gate = deferred<void>();
  const started = deferred<void>();
  let saved: Promise<unknown> | undefined;
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: {
      request: (_name: string, run: () => unknown) => {
        const result = run();
        started.resolve();
        saved = gate.promise.then(() => result);
        return saved;
      },
    },
  });
  const { mountChat, write, openPicker, modelButton, send } =
    soloModelPreferenceHarness(
      sessionAgents(
        "channel",
        [
          { id: "fast", label: "Fast", efforts: [] },
          { id: "deep", label: "Deep", efforts: [] },
        ],
        [first.pubkey, second.pubkey],
      ),
    );
  const h = mountChat();
  await write(h, "Use the peer's choice");
  await openPicker(h);
  await h.user.click(modelButton());
  await h.user.click(
    await screen.findByRole("menuitemradio", { name: "Deep" }),
  );
  await started.promise;
  const storageKey = `buzz-view.v1:${JSON.stringify(["scope", "solo:model-picks:channel"])}`;
  // Another window commits while this request's completion is still pending.
  const newer = JSON.stringify({
    [first.pubkey]: { model: "deep", type: "test/agent" },
    [second.pubkey]: { model: "deep", type: "test/agent" },
  });
  act(() => {
    localStorage.setItem(storageKey, newer);
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: storageKey,
        newValue: newer,
        storageArea: localStorage,
      }),
    );
  });
  await h.user.keyboard("{Escape}");
  act(() => expect(h.commands().replaceRecipients([first, second])).toBe(true));
  await openPicker(h);
  const peerModel = () =>
    screen
      .getAllByRole("button", { name: "Model for Honey in this chat" })
      .at(-1);
  try {
    expect(peerModel()).toHaveTextContent("Deep");
  } finally {
    await act(async () => {
      gate.resolve();
      await saved;
    });
  }
  expect(peerModel()).toHaveTextContent("Deep");
  await send(h);
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls[0]?.at(-1)).toEqual({
    [first.pubkey]: { model: "deep" },
    [second.pubkey]: { model: "deep" },
  });
});

it("keeps initial saved choices pending, then supports retry without submitting defaults", async () => {
  const gate = deferred<never>();
  const entered = deferred<void>();
  const transact = modelStorage.transactModelPicks;
  let pending = true;
  const storage = vi
    .spyOn(modelStorage, "transactModelPicks")
    .mockImplementation((...args) => {
      if (!pending) return transact(...args);
      entered.resolve();
      return gate.promise;
    });
  onTestFinished(() => storage.mockRestore());
  writeView("scope", "solo:model-picks:channel", {
    [first.pubkey]: { model: "deep", type: "test/agent" },
  });
  const { mountChat, write, send } = soloModelPreferenceHarness();
  const h = mountChat();
  try {
    await entered.promise;
    await write(h, "Keep my prompt");
    expect(
      h
        .input()
        .closest("form")
        ?.querySelector('.buzz-loading-region[aria-busy="true"]'),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    expect(
      screen.getByRole("button", { name: /Model.*for this chat/ }),
    ).toBeDisabled();
    h.submit();
    expect(h.messages.send).not.toHaveBeenCalled();
  } finally {
    await act(async () => gate.reject(new Error("IDB unavailable")));
  }
  expect(screen.getByRole("alert")).toHaveTextContent("Retry before sending");
  expect(h.input()).toHaveTextContent("Keep my prompt");
  pending = false;
  await h.user.click(
    screen.getByRole("button", { name: "Retry saved choices" }),
  );
  await choicesLoaded();
  expect(
    h.input().closest("form")?.querySelector(".buzz-loading-region"),
  ).not.toBeInTheDocument();
  await send(h);
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls[0]?.at(-1)).toEqual({
    [first.pubkey]: { model: "deep" },
  });
});

it("reuses confirmed Solo choices across remounts until they change", async () => {
  const transact = modelStorage.transactModelPicks;
  // Held storage calls run once released, as IDB does behind a long task.
  let held: ReturnType<typeof deferred<void>> | undefined;
  const storage = vi
    .spyOn(modelStorage, "transactModelPicks")
    .mockImplementation((...args) =>
      held ? held.promise.then(() => transact(...args)) : transact(...args),
    );
  onTestFinished(() => storage.mockRestore());
  const holdReads = () => {
    held = deferred<void>();
    return held;
  };
  const release = async (reads: ReturnType<typeof deferred<void>>) => {
    held = undefined;
    await act(async () => reads.resolve());
  };
  const busy = (h: ReturnType<typeof mount>) =>
    h
      .input()
      .closest("form")
      ?.querySelector('.buzz-loading-region[aria-busy="true"]');
  writeView("scope", "solo:model-picks:channel", {
    [first.pubkey]: { model: "deep", type: "test/agent" },
  });
  const { mountChat, write, openPicker, modelButton, send } =
    soloModelPreferenceHarness();
  const cold = mountChat();
  await choicesLoaded();
  cold.unmount();

  // Unchanged: the remount neither waits for storage nor loses the choice.
  const reads = holdReads();
  const unchanged = mountChat();
  expect(busy(unchanged)).toBeNull();
  await write(unchanged, "Unchanged");
  expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
  await openPicker(unchanged);
  expect(modelButton()).toHaveTextContent("Deep");
  unchanged.unmount();
  await release(reads);

  // Another window changes the choice while no composer is mounted.
  const storageKey = `buzz-view.v1:${JSON.stringify(["scope", "solo:model-picks:channel"])}`;
  const fast = JSON.stringify({
    [first.pubkey]: { model: "fast", type: "test/agent" },
  });
  act(() => {
    localStorage.setItem(storageKey, fast);
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: storageKey,
        newValue: fast,
        storageArea: localStorage,
      }),
    );
  });
  const fresh = holdReads();
  const changed = mountChat();
  await write(changed, "Changed elsewhere");
  expect(busy(changed)).not.toBeNull();
  expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
  await release(fresh);
  await choicesLoaded();
  await openPicker(changed);
  expect(modelButton()).toHaveTextContent("Fast");

  // A remount while a choice made here is saving does not reuse the old copy.
  const lock = deferred<void>();
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: {
      request: (_name: string, run: () => unknown) => lock.promise.then(run),
    },
  });
  await changed.user.click(modelButton());
  await changed.user.click(
    await screen.findByRole("menuitemradio", { name: "Deep" }),
  );
  await changed.user.keyboard("{Escape}");
  changed.unmount();
  const saving = holdReads();
  const remounted = mountChat();
  expect(busy(remounted)).not.toBeNull();
  await act(async () => lock.resolve());
  await release(saving);
  await choicesLoaded();
  await openPicker(remounted);
  await waitFor(() => expect(modelButton()).toHaveTextContent("Deep"));

  // The reread after that save is the copy the next remount reuses.
  // Send waits for the background reread to confirm the copy's version.
  remounted.unmount();
  const confirming = holdReads();
  const next = mountChat();
  expect(busy(next)).toBeNull();
  await write(next, "Changed here");
  await send(next);
  expect(next.messages.send).not.toHaveBeenCalled();
  await release(confirming);
  await waitFor(() => expect(next.messages.send).toHaveBeenCalledOnce());
  expect(next.messages.send.mock.calls[0]?.at(-1)).toEqual({
    [first.pubkey]: { model: "deep" },
  });
});

it("confirms a reused Solo choice before Send and drops it after a failed read", async () => {
  const transact = modelStorage.transactModelPicks;
  let held: ReturnType<typeof deferred<void>> | undefined;
  let failing = false;
  const storage = vi
    .spyOn(modelStorage, "transactModelPicks")
    .mockImplementation((...args) => {
      const run = () =>
        failing
          ? Promise.reject(new Error("Saved choices are unreadable"))
          : transact(...args);
      return held ? held.promise.then(run) : run();
    });
  onTestFinished(() => storage.mockRestore());
  const holdReads = () => {
    held = deferred<void>();
    return held;
  };
  const release = async (reads: ReturnType<typeof deferred<void>>) => {
    held = undefined;
    await act(async () => reads.resolve());
  };
  const busy = (h: ReturnType<typeof mount>) =>
    h
      .input()
      .closest("form")
      ?.querySelector('.buzz-loading-region[aria-busy="true"]');
  writeView("scope", "solo:model-picks:channel", {
    [first.pubkey]: { model: "deep", type: "test/agent" },
  });
  const { mountChat, write, openPicker, modelButton, send } =
    soloModelPreferenceHarness();
  const cold = mountChat();
  await choicesLoaded();
  cold.unmount();

  // Another window's write has committed, but its notification has not come.
  localStorage.setItem(
    `buzz-view.v1:${JSON.stringify(["scope", "solo:model-picks:channel"])}`,
    JSON.stringify({ [first.pubkey]: { model: "fast", type: "test/agent" } }),
  );
  const reads = holdReads();
  const warm = mountChat();
  expect(busy(warm)).toBeNull();
  await write(warm, "Warm");
  await send(warm);
  expect(warm.messages.send).not.toHaveBeenCalled();
  await release(reads);
  expect(
    await screen.findByText(
      "Saved model and effort choices changed. Check them and send again.",
    ),
  ).toBeInTheDocument();
  expect(warm.messages.send).not.toHaveBeenCalled();
  await openPicker(warm);
  expect(modelButton()).toHaveTextContent("Fast");
  await warm.user.keyboard("{Escape}");
  await send(warm);
  await waitFor(() => expect(warm.messages.send).toHaveBeenCalledOnce());
  expect(warm.messages.send.mock.calls[0]?.at(-1)).toEqual({
    [first.pubkey]: { model: "fast" },
  });
  warm.unmount();

  // A failed reread leaves no copy, so the next mount holds Send for its read.
  failing = true;
  const failed = mountChat();
  expect(busy(failed)).toBeNull();
  expect(
    await screen.findByRole("button", { name: "Retry saved choices" }),
  ).toBeInTheDocument();
  failed.unmount();
  failing = false;
  const retry = holdReads();
  const after = mountChat();
  await write(after, "After failure");
  expect(busy(after)).not.toBeNull();
  expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
  await release(retry);
  await choicesLoaded();
});

it("holds a Solo Send that a warm composer gets before its mount read starts", async () => {
  const transact = modelStorage.transactModelPicks;
  let held: ReturnType<typeof deferred<void>> | undefined;
  const storage = vi
    .spyOn(modelStorage, "transactModelPicks")
    .mockImplementation((...args) =>
      held ? held.promise.then(() => transact(...args)) : transact(...args),
    );
  setComposerStrictMode(false);
  onTestFinished(() => {
    storage.mockRestore();
    setOnComposerCommit(undefined);
    setComposerStrictMode(true);
  });
  writeView("scope", "solo:model-picks:channel", {
    [first.pubkey]: { model: "deep", type: "test/agent" },
  });
  const { mountChat, write } = soloModelPreferenceHarness();
  const h = mountChat();
  await choicesLoaded();
  await write(h, "Early", "Second Honey");
  // Another window gives the recipient a choice; its notification has not come.
  localStorage.setItem(
    `buzz-view.v1:${JSON.stringify(["scope", "solo:model-picks:channel"])}`,
    JSON.stringify({
      [first.pubkey]: { model: "deep", type: "test/agent" },
      [second.pubkey]: { model: "fast", type: "test/agent" },
    }),
  );
  const reads = deferred<void>();
  held = reads;
  let submitted = false;
  setOnComposerCommit(() => {
    if (submitted) return;
    submitted = true;
    h.submit();
  });
  h.remount();
  setOnComposerCommit(undefined);
  expect(submitted).toBe(true);
  expect(h.messages.send).not.toHaveBeenCalled();
  held = undefined;
  await act(async () => reads.resolve());
  expect(
    await screen.findByText(
      "Saved model and effort choices changed. Check them and send again.",
    ),
  ).toBeInTheDocument();
  expect(h.messages.send).not.toHaveBeenCalled();
});

it("keeps a pending Solo Send through a scope notification and holds its draft", async () => {
  const transact = modelStorage.transactModelPicks;
  let held: ReturnType<typeof deferred<void>> | undefined;
  const storage = vi
    .spyOn(modelStorage, "transactModelPicks")
    .mockImplementation((...args) =>
      held ? held.promise.then(() => transact(...args)) : transact(...args),
    );
  onTestFinished(() => storage.mockRestore());
  const holdReads = () => {
    held = deferred<void>();
    return held;
  };
  const release = async (reads: ReturnType<typeof deferred<void>>) => {
    held = undefined;
    await act(async () => reads.resolve());
  };
  writeView("scope", "solo:model-picks:channel", {
    [first.pubkey]: { model: "deep", type: "test/agent" },
  });
  const { mountChat, write, send } = soloModelPreferenceHarness();
  const cold = mountChat();
  await choicesLoaded();
  cold.unmount();

  // Another Solo chat in this scope saves its choices while Send waits.
  const reads = holdReads();
  const warm = mountChat();
  await write(warm, "Warm");
  await send(warm);
  expect(warm.messages.send).not.toHaveBeenCalled();
  act(() => {
    writeView("scope", "solo:model-picks:other-chat", {
      [first.pubkey]: { model: "fast", type: "test/agent" },
    });
  });
  await release(reads);
  await waitFor(() => expect(warm.messages.send).toHaveBeenCalledOnce());
  expect(warm.messages.send.mock.calls[0]?.at(-1)).toEqual({
    [first.pubkey]: { model: "deep" },
  });
  warm.unmount();

  // While Send waits, the draft it will send stays as it was clicked.
  const loadForward = composerForward.useComposerForward;
  const forward = vi
    .spyOn(composerForward, "useComposerForward")
    .mockImplementation((...args) => ({
      ...loadForward(...args),
      problem: undefined,
      blocked: false,
    }));
  onTestFinished(() => forward.mockRestore());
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
  const confirming = holdReads();
  const forwarding = mountChat();
  await write(forwarding, "Caption");
  const remove = () =>
    screen.getByRole("button", { name: "Remove forwarded message" });
  expect(remove()).toBeEnabled();
  forwarding.submit();
  await waitFor(() => expect(remove()).toBeDisabled());
  await release(confirming);
  await waitFor(() => expect(remove()).toBeEnabled());
  forwarding.unmount();
  forward.mockRestore();
  writeView("scope", "draft:channel", null);

  // Loading a saved draft while Send waits does not send that draft.
  const loading = holdReads();
  const replaced = mountChat();
  await write(replaced, "Mine");
  await send(replaced);
  expect(replaced.messages.send).not.toHaveBeenCalled();
  act(() => writeView("scope", "draft:channel", "Theirs"));
  await replaced.user.click(
    await screen.findByRole("button", { name: "Load saved draft" }),
  );
  expect(replaced.input()).toHaveTextContent("Theirs");
  await release(loading);
  expect(
    await screen.findByText(
      "The message changed while it waited. Check it and send again.",
    ),
  ).toBeInTheDocument();
  expect(replaced.messages.send).not.toHaveBeenCalled();
});

it("keeps New chat on its loading gate after a confirmed read", async () => {
  const transact = modelStorage.transactModelPicks;
  let held: ReturnType<typeof deferred<void>> | undefined;
  const storage = vi
    .spyOn(modelStorage, "transactModelPicks")
    .mockImplementation((...args) =>
      held ? held.promise.then(() => transact(...args)) : transact(...args),
    );
  onTestFinished(() => storage.mockRestore());
  const key = "solo:model-picks:solo:new-draft";
  writeView("scope", key, {
    [first.pubkey]: { model: "deep", type: "test/agent" },
  });
  const submission = {
    draftKey: "solo:new-draft",
    modelPicksKey: key,
    locked: false,
    disabled: false,
    submit: vi.fn(),
  };
  const { mountChat, write } = soloModelPreferenceHarness();
  const cold = mountChat("channel", { submission });
  await choicesLoaded();
  cold.unmount();
  const reads = deferred<void>();
  held = reads;
  const again = mountChat("channel", { submission });
  const busy = () =>
    again
      .input()
      .closest("form")
      ?.querySelector('.buzz-loading-region[aria-busy="true"]');
  expect(busy()).not.toBeNull();
  held = undefined;
  await act(async () => reads.resolve());
  await choicesLoaded();

  // A save in another chat rereads the picks. Keyboard Send stays refused.
  await write(again, "Start");
  const rereads = deferred<void>();
  held = rereads;
  act(() => {
    writeView("scope", "solo:model-picks:other-chat", {
      [first.pubkey]: { model: "fast", type: "test/agent" },
    });
  });
  await waitFor(() => expect(busy()).not.toBeNull());
  fireEvent.keyDown(again.input(), { key: "Enter", ctrlKey: true });
  held = undefined;
  await act(async () => rereads.resolve());
  await choicesLoaded();
  expect(submission.submit).not.toHaveBeenCalled();
});

it.each(["readable", "unreadable"])(
  "waits for a saved Solo snapshot to commit before submitting New chat after a %s acknowledgement",
  async (acknowledgement) => {
    const gate = deferred<void>();
    const completed = deferred<void>();
    let saving = false;
    let unreadable = false;
    const original = Storage.prototype.getItem;
    const read = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(function (this: Storage, key) {
        if (unreadable && key.includes("solo:model-picks:new-draft"))
          throw new Error("Saved choice acknowledgement is unreadable");
        return original.call(this, key);
      });
    onTestFinished(() => read.mockRestore());
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: {
        request: (_name: string, run: () => unknown) =>
          gate.promise.then(() => {
            const saved = run();
            unreadable = acknowledgement === "unreadable";
            return saved;
          }),
      },
    });
    const { mountChat, write, openPicker, modelButton } =
      soloModelPreferenceHarness();
    const submit = vi.fn();
    const h = mountChat("channel", {
      submission: {
        draftKey: "new-draft",
        modelPicksKey: "solo:model-picks:new-draft",
        locked: false,
        disabled: false,
        unsaved: (held) => {
          if (saving && !held) completed.resolve();
        },
        submit,
      },
    });
    await write(h, "Start with these choices");
    await openPicker(h);
    saving = true;
    await h.user.click(modelButton());
    await h.user.click(
      await screen.findByRole("menuitemradio", { name: "Deep" }),
    );
    await h.user.keyboard("{Escape}");
    await act(async () => {
      gate.resolve();
      // Persistence has finished, but this act batch has not committed its snapshot.
      await completed.promise;
      fireEvent.submit(screen.getByRole("form"));
      expect(submit).not.toHaveBeenCalled();
    });
    if (acknowledgement === "unreadable") {
      expect(
        screen.getByText(/Could not read saved model and effort/),
      ).toHaveTextContent("Retry before sending");
      unreadable = false;
      act(() => {
        fireEvent.click(
          screen.getByRole("button", { name: "Retry saved choices" }),
        );
        fireEvent.submit(screen.getByRole("form"));
        expect(submit).not.toHaveBeenCalled();
      });
    } else {
      expect(screen.getByRole("alert")).toHaveTextContent(
        "choices are still saving",
      );
    }
    await choicesLoaded();
    fireEvent.submit(screen.getByRole("form"));
    expect(submit).toHaveBeenCalledOnce();
    expect(submit.mock.calls[0]?.[3]).toEqual({
      [first.pubkey]: { model: "deep" },
    });
    expect(submit.mock.calls[0]?.[5]).toBe(
      await modelStorage.transactModelPicks(
        "scope",
        ["solo:model-picks:new-draft"],
        (tx) => tx.version("solo:model-picks:new-draft"),
      ),
    );
  },
);

it("keeps a pending Solo choice out of Send until its persistence settles", async () => {
  const gate = deferred<void>();
  const started = deferred<void>();
  let saved: Promise<unknown> | undefined;
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: {
      request: (_name: string, run: () => unknown) => {
        started.resolve();
        saved = gate.promise.then(run);
        return saved;
      },
    },
  });
  const { mountChat, write, openPicker, modelButton, send } =
    soloModelPreferenceHarness();
  const h = mountChat();
  await write(h, "Keep this prompt");
  await openPicker(h);
  await h.user.click(modelButton());
  await h.user.click(
    await screen.findByRole("menuitemradio", { name: "Deep" }),
  );
  try {
    await send(h);
    expect(h.messages.send).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "choices are still saving",
    );
    expect(h.input()).toHaveTextContent("Keep this prompt");
  } finally {
    await act(async () => {
      gate.resolve();
      await saved;
    });
  }
  await started.promise;
  await send(h);
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls[0]?.at(-1)).toEqual({
    [first.pubkey]: { model: "deep" },
  });
});

it.each(["missing", "rejected"])(
  "retains Solo intent when window ownership is %s",
  async (failure) => {
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value:
        failure === "missing"
          ? undefined
          : {
              request: async () => {
                throw new Error("Lock refused");
              },
            },
    });
    const { mountChat, write, openPicker, modelButton, send } =
      soloModelPreferenceHarness();
    const h = mountChat();
    await write(h, "Use my selection");
    await openPicker(h);
    await h.user.click(modelButton());
    await h.user.click(
      await screen.findByRole("menuitemradio", { name: "Deep" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not save model and effort",
    );
    expect(readView("scope", "solo:model-picks:channel", null)).toBeNull();
    await send(h);
    await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
    expect(h.messages.send.mock.calls[0]?.at(-1)).toEqual({
      [first.pubkey]: { model: "deep" },
    });
  },
);

it("sends and restores model and effort per Solo chat and agent", async () => {
  const { mountChat, write, openPicker, modelButton, send } =
    soloModelPreferenceHarness();
  const h = mountChat();
  await write(h, "a");
  await openPicker(h);
  await h.user.click(modelButton());
  await h.user.click(
    await screen.findByRole("menuitemradio", { name: "Deep" }),
  );
  const effort = await screen.findByLabelText("Effort for Honey in this chat");
  effort.focus();
  await h.user.keyboard("{ArrowRight}");
  await send(h);
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls[0]?.[0]).toBe("channel");
  expect(h.messages.send.mock.calls[0]?.[1]).toContain("a");
  expect(h.messages.send.mock.calls[0]?.[2]).toEqual([first.pubkey]);
  expect(h.messages.send.mock.calls[0]?.at(-1)).toEqual({
    [first.pubkey]: { model: "deep", effort: "high" },
  });
  expect(readView("scope", "solo:model-picks:channel", null)).toEqual({
    [first.pubkey]: { model: "deep", effort: "high", type: "test/agent" },
  });

  await write(h, "b", "Second Honey");
  await send(h);
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledTimes(2));
  expect(h.messages.send).toHaveBeenLastCalledWith(
    "channel",
    expect.stringContaining("b"),
    [second.pubkey],
    [],
  );

  await write(h, "c");
  await send(h);
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledTimes(3));
  expect(h.messages.send).toHaveBeenLastCalledWith(
    "channel",
    expect.stringContaining("c"),
    [first.pubkey],
    [],
    undefined,
    [],
    { [first.pubkey]: { model: "deep", effort: "high" } },
  );

  h.retarget({ channelId: "other-chat" });
  await write(h, "d");
  await openPicker(h);
  await waitFor(() => expect(modelButton()).toHaveTextContent("Fast"));
  await h.user.keyboard("{Escape}");
  h.retarget({ channelId: "channel" });
  await write(h, "e");
  await openPicker(h);
  await waitFor(() => expect(modelButton()).toHaveTextContent("Deep"));
  await send(h);
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledTimes(4));

  h.unmount();
  const reopened = mountChat();
  await reopened.user.type(reopened.input(), "d");
  await reopened.user.click(
    screen.getByRole("button", { name: "First Honey" }),
  );
  await reopened.user.click(
    await screen.findByRole("button", { name: /Model.*effort/ }),
  );
  expect(
    screen.getByRole("button", { name: "Model for Honey in this chat" }),
  ).toHaveTextContent("Deep");
  expect(
    await screen.findByLabelText("Effort for Honey in this chat"),
  ).toHaveAttribute("aria-valuetext", "High");
  await send(reopened);
  await waitFor(() => expect(reopened.messages.send).toHaveBeenCalledOnce());
  expect(reopened.messages.send.mock.calls[0]?.[1]).toContain("d");
  expect(reopened.messages.send.mock.calls[0]?.[2]).toEqual([first.pubkey]);
  expect(reopened.messages.send.mock.calls[0]?.at(-1)).toEqual({
    [first.pubkey]: { model: "deep", effort: "high" },
  });
});

it("retains an explicitly selected default Solo model and effort after provider defaults change", async () => {
  const efforts = [
    { id: "low", label: "Low" },
    { id: "high", label: "High" },
  ];
  const fast = { id: "fast", label: "Fast", effort: "low", efforts };
  const models = [fast, { id: "deep", label: "Deep", efforts }];
  const agents = sessionAgents("channel", models);
  let current = "fast";
  const type = agents.types()[0];
  if (!type) throw new Error("The fixture agent type should exist.");
  const types = [{ ...type, models: () => ({ current, models }) }];
  const { mountChat, write, openPicker, modelButton, send } =
    soloModelPreferenceHarness({ ...agents, types: () => types } as Agents);
  const h = mountChat();
  await write(h, "pin the default");
  await openPicker(h);
  for (const name of ["Deep", "Fast"]) {
    await h.user.click(modelButton());
    await h.user.click(await screen.findByRole("menuitemradio", { name }));
  }
  const effort = await screen.findByLabelText("Effort for Honey in this chat");
  effort.focus();
  await h.user.keyboard("{ArrowRight}{Home}");
  expect(effort).toHaveAttribute("aria-valuetext", "Low");
  expect(readView("scope", "solo:model-picks:channel", null)).toEqual({
    [first.pubkey]: { model: "fast", effort: "low", type: "test/agent" },
  });
  await send(h);
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  h.unmount();
  current = "deep";
  fast.effort = "high";
  const reopened = mountChat();
  await write(reopened, "keep Fast");
  await openPicker(reopened);
  expect(modelButton()).toHaveTextContent("Fast");
  expect(
    await screen.findByLabelText("Effort for Honey in this chat"),
  ).toHaveAttribute("aria-valuetext", "Low");
  await send(reopened);
  await waitFor(() => expect(reopened.messages.send).toHaveBeenCalledOnce());
  expect(reopened.messages.send).toHaveBeenLastCalledWith(
    "channel",
    expect.stringContaining("keep Fast"),
    [first.pubkey],
    [],
    undefined,
    [],
    { [first.pubkey]: { model: "fast", effort: "low" } },
  );
});

it("keeps newer Solo choices when a background upload restores its draft", async () => {
  const { mountChat, write, openPicker, modelButton, send } =
    soloModelPreferenceHarness();
  const h = mountChat();
  const gate = deferred<ReturnType<typeof uploadDescriptor>>();
  const upload = vi.fn(() => gate.promise);
  h.retarget({ session: { ...h.session, attachments: { upload } } });
  await write(h, "original caption");
  await openPicker(h);
  await h.user.click(modelButton());
  await h.user.click(
    await screen.findByRole("menuitemradio", { name: "Deep" }),
  );
  await h.user.keyboard("{Escape}");
  attachByPaste(h.input(), attachmentFile("original.txt"));
  try {
    await waitFor(() => expect(upload).toHaveBeenCalledOnce());
    await send(h);
    await waitFor(() =>
      expect(h.input().value).not.toContain("original caption"),
    );
    await openPicker(h);
    await h.user.click(
      screen.getByRole("button", { name: "Reset model and effort" }),
    );
    await h.user.keyboard("{Escape}");
  } finally {
    await act(async () => gate.reject(new Error("offline")));
  }
  await waitFor(() => expect(h.input().value).toContain("original caption"));
  expect(readView("scope", "solo:model-picks:channel", null)).toEqual({});
  await openPicker(h);
  expect(modelButton()).toHaveTextContent("Fast");
  await h.user.keyboard("{Escape}");
  await h.user.click(
    screen.getByRole("button", { name: "Remove original.txt" }),
  );
  await send(h);
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send).toHaveBeenLastCalledWith(
    "channel",
    expect.stringContaining("original caption"),
    [first.pubkey],
    [],
  );
});

it("retries an unreadable initial Solo preference without silently sending defaults", async () => {
  const { mountChat, write, openPicker, modelButton, send } =
    soloModelPreferenceHarness();
  writeView("scope", "solo:model-picks:channel", {
    [first.pubkey]: { model: "deep", effort: "high", type: "test/agent" },
  });
  const storageKey = `buzz-view.v1:${JSON.stringify(["scope", "solo:model-picks:channel"])}`;
  const getItem = Storage.prototype.getItem;
  let unavailable = true;
  const read = vi
    .spyOn(Storage.prototype, "getItem")
    .mockImplementation(function (this: Storage, key) {
      if (key === storageKey && unavailable)
        throw new DOMException("Storage unavailable");
      return getItem.call(this, key);
    });
  onTestFinished(() => read.mockRestore());
  const h = mountChat();
  await write(h, "Keep my saved model");
  await send(h);
  expect(
    await screen.findByText(/Could not read saved model and effort/),
  ).toBeVisible();
  expect(h.messages.send).not.toHaveBeenCalled();
  await h.user.click(
    screen.getByRole("button", { name: "Retry saved choices" }),
  );
  expect(
    screen.getByText(/Could not read saved model and effort/),
  ).toBeVisible();
  unavailable = false;
  await h.user.click(
    screen.getByRole("button", { name: "Retry saved choices" }),
  );
  await openPicker(h);
  expect(modelButton()).toHaveTextContent("Deep");
  await send(h);
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls[0]?.at(-1)).toEqual({
    [first.pubkey]: { model: "deep", effort: "high" },
  });
});

it("discloses supported fallbacks for unavailable saved Solo choices", async () => {
  const { mountChat, modelButton, send } = soloModelPreferenceHarness();
  const removedModelPick = {
    model: "removed",
    effort: "high",
    type: "test/agent",
  };
  writeView("scope", "solo:model-picks:channel", {
    [first.pubkey]: removedModelPick,
  });
  const unsupported = mountChat();
  await unsupported.user.type(unsupported.input(), "a");
  await unsupported.user.click(
    screen.getByRole("button", { name: "First Honey" }),
  );
  const trigger = await screen.findByRole("button", { name: /Model.*effort/ });
  expect(trigger).toHaveAttribute("data-selected", "");
  expect(trigger).toHaveAccessibleDescription(
    /Saved model is unavailable\. Using Fast with the provider's default effort\./,
  );
  expect(readView("scope", "solo:model-picks:channel", null)).toEqual({
    [first.pubkey]: removedModelPick,
  });
  await unsupported.user.click(trigger);
  const modelStatus = within(screen.getByRole("dialog")).getByRole("status", {
    name: "Saved model and effort availability",
  });
  expect(modelStatus).toHaveTextContent(
    /Saved model is unavailable\. Using Fast with the provider's default effort\./,
  );
  expect(modelButton()).toHaveTextContent("Fast");
  expect(
    await screen.findByLabelText("Effort for Honey in this chat"),
  ).toHaveAttribute("aria-valuetext", "Default");
  await send(unsupported);
  await waitFor(() => expect(unsupported.messages.send).toHaveBeenCalledOnce());
  expect(unsupported.messages.send).toHaveBeenCalledWith(
    "channel",
    expect.stringContaining("a"),
    [first.pubkey],
    [],
  );
  expect(readView("scope", "solo:model-picks:channel", null)).toEqual({
    [first.pubkey]: removedModelPick,
  });

  unsupported.unmount();
  const removedEffortPick = {
    model: "deep",
    effort: "ultra",
    type: "test/agent",
  };
  writeView("scope", "solo:model-picks:channel", {
    [first.pubkey]: removedEffortPick,
  });
  const unsupportedEffort = mountChat();
  await unsupportedEffort.user.type(unsupportedEffort.input(), "b");
  await unsupportedEffort.user.click(
    screen.getByRole("button", { name: "First Honey" }),
  );
  const effortTrigger = await screen.findByRole("button", {
    name: /Model.*effort/,
  });
  await waitFor(() =>
    expect(effortTrigger).toHaveAccessibleDescription(
      /Saved effort is unavailable for Deep\. Using Deep with the provider's default effort\./,
    ),
  );
  await unsupportedEffort.user.click(effortTrigger);
  const effortStatus = within(screen.getByRole("dialog")).getByRole("status", {
    name: "Saved model and effort availability",
  });
  expect(effortStatus).toHaveTextContent(
    /Saved effort is unavailable for Deep\. Using Deep with the provider's default effort\./,
  );
  expect(
    await screen.findByLabelText("Effort for Honey in this chat"),
  ).toHaveAttribute("aria-valuetext", "Default");
  expect(readView("scope", "solo:model-picks:channel", null)).toEqual({
    [first.pubkey]: removedEffortPick,
  });
  await unsupportedEffort.user.keyboard("{Escape}");
  await send(unsupportedEffort);
  await waitFor(() =>
    expect(unsupportedEffort.messages.send).toHaveBeenCalledOnce(),
  );
  expect(unsupportedEffort.messages.send.mock.calls[0]?.[1]).toContain("b");
  expect(unsupportedEffort.messages.send.mock.calls[0]?.[2]).toEqual([
    first.pubkey,
  ]);
  expect(unsupportedEffort.messages.send.mock.calls[0]?.at(-1)).toEqual({
    [first.pubkey]: { model: "deep" },
  });
  expect(readView("scope", "solo:model-picks:channel", null)).toEqual({
    [first.pubkey]: removedEffortPick,
  });
  unsupportedEffort.unmount();
});

it.each([
  {
    description: "a removed saved model",
    savedPick: { model: "removed", effort: "high", type: "test/agent" },
    expected:
      /Saved model is unavailable\. Send omits model and effort overrides; the agent or provider decides which model runs\./,
  },
  {
    description: "an unavailable effort-only pick",
    savedPick: { effort: "high", type: "test/agent" },
    expected:
      /Saved effort is unavailable\. Send omits model and effort overrides; the agent or provider decides which model runs\./,
  },
])(
  "does not promise the first listed model when no current model is available for $description",
  async ({ savedPick, expected }) => {
    const models = [{ id: "fast", label: "Fast", efforts: [] }];
    const readyAgents = sessionAgents("channel", models);
    const type = readyAgents.types()[0];
    if (!type) throw new Error("The fixture agent type should exist.");
    const noCurrentTypes = [
      { ...type, models: () => ({ current: "", models }) },
    ];
    const agents = {
      ...readyAgents,
      types: () => noCurrentTypes,
    } as Agents;
    const { mountChat, send } = soloModelPreferenceHarness(agents);
    writeView("scope", "solo:model-picks:channel", {
      [first.pubkey]: savedPick,
    });
    const composer = mountChat();
    await composer.user.type(composer.input(), "a");
    await composer.user.click(
      screen.getByRole("button", { name: "First Honey" }),
    );

    const trigger = await screen.findByRole("button", {
      name: /Model.*effort/,
    });
    expect(trigger).toHaveAccessibleDescription(expected);
    await composer.user.click(trigger);
    expect(
      within(screen.getByRole("dialog")).getByRole("status", {
        name: "Saved model and effort availability",
      }),
    ).toHaveTextContent(expected);
    await send(composer);

    await waitFor(() => expect(composer.messages.send).toHaveBeenCalledOnce());
    expect(composer.messages.send.mock.calls[0]?.slice(0, 4)).toEqual([
      "channel",
      expect.stringContaining("a"),
      [first.pubkey],
      [],
    ]);
    expect(composer.messages.send.mock.calls[0]).toHaveLength(4);
    expect(readView("scope", "solo:model-picks:channel", null)).toEqual({
      [first.pubkey]: savedPick,
    });
    composer.unmount();
  },
);

it("waits for a saved Solo pick's catalog before disclosing its fallback", async () => {
  let resolveModels!: (models: Models) => void;
  const pendingModels = new Promise<Models>((resolve) => {
    resolveModels = resolve;
  });
  const readyAgents = sessionAgents("channel");
  const type = readyAgents.types()[0];
  if (!type) throw new Error("The fixture agent type should exist.");
  const delayedTypes = [{ ...type, models: () => pendingModels }];
  const agents = {
    ...readyAgents,
    types: () => delayedTypes,
  } as Agents;
  const { mountChat, write } = soloModelPreferenceHarness(agents);
  const savedPick = {
    model: "removed",
    effort: "high",
    type: "test/agent",
  };
  writeView("scope", "solo:model-picks:channel", {
    [first.pubkey]: savedPick,
  });
  const h = mountChat();
  try {
    await write(h, "Wait for the catalog");
    const trigger = await screen.findByRole("button", {
      name: "Model, effort, and session controls for this chat",
    });
    expect(trigger).not.toHaveAttribute("data-selected");
    expect(trigger).not.toHaveAccessibleDescription(
      /Saved model is unavailable/,
    );
    await h.user.click(trigger);
    const dialog = within(screen.getByRole("dialog"));
    const availability = dialog.getByRole("status", {
      name: "Saved model and effort availability",
    });
    expect(availability).toHaveTextContent(/^\s*$/);
    expect(
      screen.getByText("Loading model and effort…").closest("[role=status]"),
    ).toHaveAttribute("aria-busy", "true");
    expect(
      screen.queryByText(/Saved model is unavailable/),
    ).not.toBeInTheDocument();

    await act(async () => {
      resolveModels({
        current: "fast",
        models: [{ id: "fast", label: "Fast", efforts: [] }],
      });
      await pendingModels;
    });
    const status = await dialog.findByRole("status", {
      name: "Saved model and effort availability",
    });
    expect(status).toBe(availability);
    expect(status).toHaveTextContent(
      /Saved model is unavailable\. Using Fast\./,
    );
    expect(status).toBeVisible();
    expect(trigger).toHaveAttribute("data-selected", "");
    expect(trigger).toHaveAccessibleDescription(
      /Saved model is unavailable\. Using Fast\./,
    );
    expect(readView("scope", "solo:model-picks:channel", null)).toEqual({
      [first.pubkey]: savedPick,
    });
  } finally {
    h.unmount();
    resolveModels({
      current: "fast",
      models: [{ id: "fast", label: "Fast", efforts: [] }],
    });
    await pendingModels;
  }
});

it("shows an unavailable Solo pick when the catalog has no selectable controls", async () => {
  const { mountChat } = soloModelPreferenceHarness(
    sessionAgents(
      "channel",
      [{ id: "fast", label: "Fast", efforts: [] }],
      [first.pubkey],
      false,
    ),
  );
  const removedPick = {
    model: "removed",
    effort: "high",
    type: "test/agent",
  };
  writeView("scope", "solo:model-picks:channel", {
    [first.pubkey]: removedPick,
  });

  const composer = mountChat();
  await composer.user.type(composer.input(), "a");
  await composer.user.click(
    screen.getByRole("button", { name: "First Honey" }),
  );

  const trigger = await screen.findByRole("button", { name: /Model.*effort/ });
  expect(trigger).toHaveAccessibleDescription(
    /Saved model is unavailable\. Using Fast\./,
  );
  await composer.user.click(trigger);
  const dialog = within(screen.getByRole("dialog"));
  const status = dialog.getByRole("status", {
    name: "Saved model and effort availability",
  });
  expect(status).toHaveTextContent(/Saved model is unavailable\. Using Fast\./);
  const cardNotice = dialog
    .getAllByText(/Saved model is unavailable\. Using Fast\./)
    .find((node) => node.closest("[data-agent-model-card]"));
  expect(cardNotice).toBeDefined();
  if (!cardNotice)
    throw new Error("The fallback notice should be in its card.");
  expect(cardNotice).toBeVisible();
  expect(screen.getByText(/Fast · No thinking options/)).toBeVisible();
  expect(readView("scope", "solo:model-picks:channel", null)).toEqual({
    [first.pubkey]: removedPick,
  });
  await composer.user.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: "Reset model and effort",
    }),
  );
  expect(readView("scope", "solo:model-picks:channel", null)).toEqual({});
  expect(composer.input()).toHaveFocus();
  composer.unmount();
});

it.each([true, false])(
  "does not claim a supported fallback when the loaded catalog has no models (session controls: %s)",
  async (includeSessionControls) => {
    const { mountChat, send } = soloModelPreferenceHarness(
      sessionAgents("channel", [], [first.pubkey], includeSessionControls),
    );
    const savedPick = {
      model: "removed",
      effort: "high",
      type: "test/agent",
    };
    writeView("scope", "solo:model-picks:channel", {
      [first.pubkey]: savedPick,
    });
    const composer = mountChat();
    const publish = vi.fn<Outbox["send"]>(() => "sent");
    composer.messages.send.mockImplementation(
      createMessages(
        { supports: () => true, send: publish } as unknown as Outbox,
        first.pubkey,
        () => undefined,
        () => [],
        () => {},
      ).send,
    );
    await composer.user.type(composer.input(), "Use the agent default");
    await composer.user.click(
      screen.getByRole("button", { name: "First Honey" }),
    );

    const trigger = await screen.findByRole("button", {
      name: /Model.*effort/,
    });
    expect(trigger).toHaveAccessibleDescription(
      /Saved model is unavailable\. No supported model is listed in the loaded catalog\. Send omits model and effort overrides and uses the agent's defaults\./,
    );
    await composer.user.click(trigger);
    const availability = within(screen.getByRole("dialog")).getByRole(
      "status",
      {
        name: "Saved model and effort availability",
      },
    );
    expect(availability).toHaveTextContent(
      /No supported model is listed in the loaded catalog\. Send omits model and effort overrides and uses the agent's defaults\./,
    );
    expect(screen.getByText("Model unavailable")).toBeVisible();
    expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
    expect(readView("scope", "solo:model-picks:channel", null)).toEqual({
      [first.pubkey]: savedPick,
    });

    await send(composer);
    await waitFor(() => expect(composer.messages.send).toHaveBeenCalledOnce());
    expect(publish).toHaveBeenCalledOnce();
    expect(
      publish.mock.calls[0]?.[0].tags.filter(
        ([name]) => name === "model" || name === "effort",
      ),
    ).toEqual([]);
    expect(readView("scope", "solo:model-picks:channel", null)).toEqual({
      [first.pubkey]: savedPick,
    });
    composer.unmount();
  },
);

it.each([
  { missing: "inventory", recovery: "retry" },
  { missing: "type", recovery: "reset" },
])(
  "recovers missing Solo $missing with $recovery and keeps retained choices usable",
  async ({ missing, recovery }) => {
    let resolveModels!: (value: Models) => void;
    const pendingModels = new Promise<Models>((resolve) => {
      resolveModels = resolve;
    });
    const readyAgents = sessionAgents("channel");
    const type = readyAgents.types()[0];
    if (!type) throw new Error("The fixture agent type should exist.");
    const delayedTypes = [{ ...type, models: () => pendingModels }];
    const readySnapshot = readyAgents.snapshot();
    let snapshot: ReturnType<Agents["snapshot"]> = {
      ...readySnapshot,
      status: missing === "type" ? "ready" : "loading",
      agents: missing === "type" ? readySnapshot.agents : [],
    };
    let typesAvailable = missing !== "type";
    const absentTypes: ReturnType<Agents["types"]> = [];
    const listeners = new Set<() => void>();
    const loadInventory = () => {
      snapshot = readySnapshot;
      typesAvailable = true;
      for (const listener of listeners) listener();
    };
    const agents = {
      ...readyAgents,
      snapshot: () => snapshot,
      find: (pubkey: string) =>
        snapshot.agents.find((agent) => agent.pubkey === pubkey),
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      types: () => (typesAvailable ? delayedTypes : absentTypes),
    } as Agents;
    const { mountChat, write, send } = soloModelPreferenceHarness(agents);
    writeView("scope", "solo:model-picks:channel", {
      [first.pubkey]: { model: "deep", effort: "high", type: "test/agent" },
    });
    const h = mountChat();
    const refresh = vi.fn(async () => loadInventory());
    Object.assign(h.session, {
      agentChoices: { ...h.session.agentChoices, refresh },
    });
    try {
      await write(h, "a");
      await send(h);
      expect(h.messages.send).not.toHaveBeenCalled();
      expect(await screen.findByRole("alert")).toHaveTextContent(
        missing === "type"
          ? "Saved model and effort choices could not be loaded"
          : "Saved model and effort choices are still loading",
      );
      act(() => {
        snapshot = { ...snapshot, status: "error", error: "Inventory offline" };
        for (const listener of listeners) listener();
      });
      await send(h);
      expect(h.messages.send).not.toHaveBeenCalled();
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Saved model and effort choices could not be loaded",
      );
      await h.user.click(
        screen.getByRole("button", { name: "Model and effort for this chat" }),
      );
      if (recovery === "reset") {
        await h.user.click(
          screen.getByRole("button", { name: "Reset model and effort" }),
        );
        expect(readView("scope", "solo:model-picks:channel", null)).toEqual({});
        await send(h);
        await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
        expect(h.messages.send).toHaveBeenLastCalledWith(
          "channel",
          expect.stringContaining("a"),
          [first.pubkey],
          [],
        );
        expect(refresh).not.toHaveBeenCalled();
        return;
      }
      await h.user.click(screen.getByRole("button", { name: "Retry agents" }));
      expect(refresh).toHaveBeenCalledOnce();
      await h.user.keyboard("{Escape}");
      await send(h);
      expect(h.messages.send).not.toHaveBeenCalled();
    } finally {
      await act(async () => {
        loadInventory();
        resolveModels({
          current: "fast",
          models: [
            {
              id: "fast",
              label: "Fast",
              efforts: [{ id: "low", label: "Low" }],
            },
            {
              id: "deep",
              label: "Deep",
              efforts: [{ id: "high", label: "High" }],
            },
          ],
        });
        await pendingModels;
      });
    }
    await send(h);
    await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
    expect(h.messages.send.mock.calls[0]?.at(-1)).toEqual({
      [first.pubkey]: { model: "deep", effort: "high" },
    });
    act(() => {
      snapshot = {
        ...readySnapshot,
        status: "error",
        error: "Inventory refresh offline",
      };
      for (const listener of listeners) listener();
    });
    await write(h, "keep using the loaded choices");
    await h.user.click(
      await screen.findByRole("button", { name: /Model.*effort/ }),
    );
    expect(
      await screen.findByRole("button", {
        name: "Model for Honey in this chat",
      }),
    ).toHaveTextContent("Deep");
    expect(
      await screen.findByLabelText("Effort for Honey in this chat"),
    ).toHaveAttribute("aria-valuetext", "High");
    await send(h);
    await waitFor(() => expect(h.messages.send).toHaveBeenCalledTimes(2));
    expect(h.messages.send).toHaveBeenLastCalledWith(
      "channel",
      expect.stringContaining("keep using the loaded choices"),
      [first.pubkey],
      [],
      undefined,
      [],
      { [first.pubkey]: { model: "deep", effort: "high" } },
    );
  },
);

it("keeps saved Solo choices after catalog failure and retries before sending", async () => {
  const agents = sessionAgents("channel", [
    { id: "fast", label: "Fast", efforts: [] },
    {
      id: "deep",
      label: "Deep",
      efforts: [{ id: "high", label: "High" }],
    },
  ]);
  const type = agents.types()[0];
  if (!type?.models) throw new Error("Expected a model catalog");
  const models = vi
    .fn(type.models)
    .mockRejectedValue(new Error("Catalog offline"));
  const types = [{ ...type, models }];
  const { mountChat, write, openPicker, modelButton, send } =
    soloModelPreferenceHarness({ ...agents, types: () => types });
  writeView("scope", "solo:model-picks:channel", {
    [first.pubkey]: { model: "deep", effort: "high", type: "test/agent" },
  });
  const h = mountChat();
  await write(h, "Keep my choices");
  const trigger = await screen.findByRole("button", {
    name: "Model, effort, and session controls for this chat",
  });
  expect(trigger).not.toHaveAttribute("data-selected");
  expect(trigger).not.toHaveAccessibleDescription(
    /Saved model is unavailable|Saved effort is unavailable/,
  );
  await openPicker(h);
  await screen.findByText("Model and effort could not be loaded.");
  expect(
    screen.queryByText(
      /Saved model is unavailable|Saved effort is unavailable/,
    ),
  ).not.toBeInTheDocument();
  await send(h);
  expect(h.messages.send).not.toHaveBeenCalled();
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Saved model and effort choices could not be loaded",
  );
  await openPicker(h);
  models.mockImplementation(type.models);
  await h.user.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(modelButton()).toHaveTextContent("Deep"));
  await send(h);
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls[0]?.at(-1)).toEqual({
    [first.pubkey]: { model: "deep", effort: "high" },
  });
});

it("resets all displayed Solo agents against storage before its event arrives", async () => {
  const agents = sessionAgents(
    "channel",
    [
      { id: "fast", label: "Fast", efforts: [] },
      { id: "deep", label: "Deep", efforts: [] },
    ],
    [first.pubkey, second.pubkey],
  );
  const { mountChat, write, openPicker, send } =
    soloModelPreferenceHarness(agents);
  const unrelated = { model: "deep", type: "test/agent" };
  writeView("scope", "solo:model-picks:channel", {
    [first.pubkey]: { model: "deep", type: "test/agent" },
    [resourceOwner]: unrelated,
  });
  const h = mountChat();
  await write(h, "a");
  await h.user.click(screen.getByRole("button", { name: "Second Honey" }));
  await openPicker(h);
  await waitFor(() =>
    expect(
      screen.getAllByRole("button", {
        name: "Model for Honey in this chat",
      }),
    ).toHaveLength(2),
  );
  // Another window has written, but this window has not received its event.
  localStorage.setItem(
    `buzz-view.v1:${JSON.stringify(["scope", "solo:model-picks:channel"])}`,
    JSON.stringify({
      [first.pubkey]: { model: "deep", type: "test/agent" },
      [second.pubkey]: { model: "deep", type: "test/agent" },
      [resourceOwner]: unrelated,
    }),
  );
  await h.user.click(
    screen.getByRole("button", { name: "Reset model and effort" }),
  );
  expect(readView("scope", "solo:model-picks:channel", null)).toEqual({
    [resourceOwner]: unrelated,
  });
  await send(h);
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send).toHaveBeenCalledWith(
    "channel",
    expect.stringContaining("a"),
    [first.pubkey, second.pubkey],
    [],
  );
});

it("rebases picker edits onto storage updated before the displayed choices rerender", async () => {
  const agents = sessionAgents(
    "channel",
    [
      { id: "fast", label: "Fast", efforts: [] },
      { id: "deep", label: "Deep", efforts: [] },
    ],
    [first.pubkey, second.pubkey],
  );
  const { mountChat, write, openPicker, send } =
    soloModelPreferenceHarness(agents);
  const key = "solo:model-picks:channel";
  const fast = { model: "fast", type: "test/agent" };
  const deep = { model: "deep", type: "test/agent" };
  writeView("scope", key, { [first.pubkey]: fast, [second.pubkey]: fast });
  const h = mountChat();
  await write(h, "a");
  await h.user.click(screen.getByRole("button", { name: "Second Honey" }));
  await openPicker(h);
  const models = await screen.findAllByRole("button", {
    name: "Model for Honey in this chat",
  });
  expect(models).toHaveLength(2);
  const firstModel = models[0];
  if (!firstModel) throw new Error("Expected the first agent's model control");
  await h.user.click(firstModel);
  const option = await screen.findByRole("menuitemradio", { name: "Deep" });
  const storageKey = `buzz-view.v1:${JSON.stringify(["scope", key])}`;
  act(() => {
    localStorage.setItem(
      storageKey,
      JSON.stringify({ [first.pubkey]: fast, [second.pubkey]: deep }),
    );
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: storageKey,
        storageArea: localStorage,
      }),
    );
    fireEvent.click(option);
  });
  expect(readView("scope", key, null)).toEqual({
    [first.pubkey]: deep,
    [second.pubkey]: deep,
  });
  await send(h);
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls[0]?.at(-1)).toEqual({
    [first.pubkey]: { model: "deep" },
    [second.pubkey]: { model: "deep" },
  });
});

it("keeps unsaved Solo choices across edits to another agent and storage updates", async () => {
  const agents = sessionAgents(
    "channel",
    [
      { id: "fast", label: "Fast", efforts: [] },
      { id: "deep", label: "Deep", efforts: [] },
    ],
    [first.pubkey, second.pubkey],
  );
  const { mountChat, write, openPicker, modelButton, send } =
    soloModelPreferenceHarness(agents);
  const storageKey = `buzz-view.v1:${JSON.stringify(["scope", "solo:model-picks:channel"])}`;
  const h = mountChat();
  await write(h, "a");
  const originalSetItem = Storage.prototype.setItem;
  const failedWrite = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(function (this: Storage, key, value) {
      if (key === storageKey) throw new DOMException("Storage is full");
      originalSetItem.call(this, key, value);
    });
  onTestFinished(() => failedWrite.mockRestore());
  await openPicker(h);
  await h.user.click(modelButton());
  await h.user.click(
    await screen.findByRole("menuitemradio", { name: "Deep" }),
  );
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Could not save model and effort for this chat",
  );
  await h.user.keyboard("{Escape}");
  const unrelated = { model: "deep", type: "test/agent" };
  act(() => {
    originalSetItem.call(
      localStorage,
      storageKey,
      JSON.stringify({ [resourceOwner]: unrelated }),
    );
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: storageKey,
        storageArea: localStorage,
      }),
    );
  });
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Could not save model and effort for this chat",
  );
  await h.user.click(screen.getByRole("button", { name: "Second Honey" }));
  await openPicker(h);
  const models = await waitFor(() => {
    const buttons = screen.getAllByRole("button", {
      name: "Model for Honey in this chat",
    });
    expect(buttons).toHaveLength(2);
    return buttons;
  });
  expect(models[0]).toHaveTextContent("Deep");
  const secondModel = models[1];
  if (!secondModel) throw new Error("The second agent's model should exist.");
  await h.user.click(secondModel);
  await h.user.click(
    await screen.findByRole("menuitemradio", { name: "Deep" }),
  );
  await send(h);
  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls[0]?.at(-1)).toEqual({
    [first.pubkey]: { model: "deep" },
    [second.pubkey]: { model: "deep" },
  });
  failedWrite.mockRestore();
  await write(h, "b");
  await h.user.click(screen.getByRole("button", { name: "Second Honey" }));
  await openPicker(h);
  const restoredSecondModel = screen.getAllByRole("button", {
    name: "Model for Honey in this chat",
  })[1];
  if (!restoredSecondModel)
    throw new Error("The second agent's model should exist after sending.");
  await h.user.click(restoredSecondModel);
  await h.user.click(
    await screen.findByRole("menuitemradio", { name: "Fast" }),
  );
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(readView("scope", "solo:model-picks:channel", null)).toEqual({
    [first.pubkey]: { model: "deep", type: "test/agent" },
    [second.pubkey]: { model: "fast", type: "test/agent" },
    [resourceOwner]: unrelated,
  });
});

it("resets saved Solo choices and reports persistence failures", async () => {
  const { mountChat, openPicker, modelButton, send } =
    soloModelPreferenceHarness();
  writeView("scope", "solo:model-picks:channel", {
    [first.pubkey]: { model: "deep", effort: "high", type: "test/agent" },
    [second.pubkey]: { model: "deep", effort: "low", type: "test/agent" },
  });
  const resetChat = mountChat();
  await resetChat.user.type(resetChat.input(), "a");
  await resetChat.user.click(
    screen.getByRole("button", { name: "First Honey" }),
  );
  await openPicker(resetChat);
  await resetChat.user.click(
    screen.getByRole("button", { name: "Reset model and effort" }),
  );
  expect(readView("scope", "solo:model-picks:channel", null)).toEqual({
    [second.pubkey]: { model: "deep", effort: "low", type: "test/agent" },
  });
  await send(resetChat);
  await waitFor(() => expect(resetChat.messages.send).toHaveBeenCalledOnce());
  expect(resetChat.messages.send).toHaveBeenCalledWith(
    "channel",
    expect.stringContaining("a"),
    [first.pubkey],
    [],
  );
  const key = `buzz-view.v1:${JSON.stringify([
    "scope",
    "solo:model-picks:channel",
  ])}`;
  const originalSetItem = Storage.prototype.setItem;
  const failedWrite = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(function (this: Storage, storageKey, value) {
      if (storageKey === key) throw new DOMException("Storage is full");
      originalSetItem.call(this, storageKey, value);
    });
  onTestFinished(() => failedWrite.mockRestore());

  await resetChat.user.type(resetChat.input(), "b");
  await openPicker(resetChat);
  await resetChat.user.click(modelButton());
  await resetChat.user.click(
    await screen.findByRole("menuitemradio", { name: "Deep" }),
  );
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Could not save model and effort for this chat",
  );
  await send(resetChat);
  await waitFor(() => expect(resetChat.messages.send).toHaveBeenCalledTimes(2));
  expect(resetChat.messages.send.mock.calls[1]?.[1]).toContain("b");
  expect(resetChat.messages.send.mock.calls[1]?.[2]).toEqual([first.pubkey]);
  expect(resetChat.messages.send.mock.calls[1]?.at(-1)).toEqual({
    [first.pubkey]: { model: "deep" },
  });
});

it("publishes a queued Solo message with the model and effort captured at submit", async () => {
  localStorage.setItem("buzz-follow-up-behavior.v1", "queue");
  const agents = sessionAgents("channel", [
    { id: "fast", label: "Fast", efforts: [] },
    {
      id: "deep",
      label: "Deep",
      efforts: [
        { id: "low", label: "Low" },
        { id: "high", label: "High" },
      ],
    },
  ]);
  const h = mount(
    {
      soloConversation: true,
      ownSoloConversation: true,
      chatPresentation: true,
      requireMention: true,
    },
    undefined,
    "viewer",
    agents,
  );
  h.setLibrary([first]);
  h.setProfiles(new Map([[first.pubkey, { name: "Honey", isAgent: true }]]));
  const activityListeners = new Set<() => void>();
  let activity = {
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
  const channel = {
    id: "channel",
    channelType: "solo" as const,
    creator: "viewer",
    archived: false,
    readOnly: false,
  };
  const channelList = { status: "ready" as const, channels: [channel] };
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
          members: [first.pubkey],
        }),
        addAgents: vi.fn(),
      },
      agentActivity: {
        activate: () => () => {},
        snapshot: () => activity,
        subscribe: (listener: () => void) => {
          activityListeners.add(listener);
          return () => activityListeners.delete(listener);
        },
      },
    } as unknown as RelaySession,
  });

  await h.user.type(h.input(), "Queued with the deep model");
  await h.user.click(screen.getByRole("button", { name: "First Honey" }));
  await h.user.click(
    await screen.findByRole("button", { name: /Model.*effort/ }),
  );
  await h.user.click(
    await screen.findByRole("button", { name: "Model for Honey in this chat" }),
  );
  await h.user.click(
    await screen.findByRole("menuitemradio", { name: "Deep" }),
  );
  const effort = await screen.findByLabelText("Effort for Honey in this chat");
  effort.focus();
  await h.user.keyboard("{ArrowRight}");
  await h.user.keyboard("{Escape}");
  await h.user.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByRole("region", { name: "Queued follow-ups" });
  expect(h.messages.send).not.toHaveBeenCalled();

  await h.user.type(h.input(), "Next message");
  await h.user.click(screen.getByRole("button", { name: "First Honey" }));
  await h.user.click(
    await screen.findByRole("button", { name: /Model.*effort/ }),
  );
  await h.user.click(
    await screen.findByRole("button", { name: "Model for Honey in this chat" }),
  );
  await h.user.click(
    await screen.findByRole("menuitemradio", { name: "Fast" }),
  );
  activity = {
    ...activity,
    local: activity.local.map((row) => ({ ...row, state: "done" })),
  };
  act(() => {
    for (const listener of activityListeners) listener();
  });

  await waitFor(() => expect(h.messages.send).toHaveBeenCalledOnce());
  expect(h.messages.send.mock.calls[0]?.[0]).toBe("channel");
  expect(h.messages.send.mock.calls[0]?.[1]).toContain(
    "Queued with the deep model",
  );
  expect(h.messages.send.mock.calls[0]?.[2]).toEqual([first.pubkey]);
  expect(h.messages.send.mock.calls.at(-1)?.at(-1)).toEqual({
    [first.pubkey]: { model: "deep", effort: "high" },
  });
});

it("opens the effort picker at the effort the agent's next run uses", async () => {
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
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
        ],
        effort: "medium",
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
  const h = mount({}, undefined, undefined, agents);
  const open = async () => {
    await h.user.click(
      await screen.findByRole("button", {
        name: /Model.*effort/,
      }),
    );
    return screen.findByLabelText("Effort for Honey's next run");
  };
  const send = async () => {
    await h.user.keyboard("{Escape}");
    await h.user.click(screen.getByRole("button", { name: "Send message" }));
  };
  await h.user.type(h.input(), "think hard");
  await h.user.click(screen.getByRole("button", { name: "First Honey" }));
  const slider = await open();
  expect(slider).toHaveAttribute("aria-valuetext", "Medium");
  // A known level is drawn like a picked one, not muted.
  expect(slider.closest("[data-unknown]")).toBeNull();
  slider.focus();
  await h.user.keyboard("{ArrowRight}");
  expect(slider).toHaveAttribute("aria-valuetext", "High");
  // Back to the agent's own effort is no pick at all.
  await h.user.keyboard("{ArrowLeft}");
  expect(slider).toHaveAttribute("aria-valuetext", "Medium");
  await send();
  expect(h.messages.send).toHaveBeenLastCalledWith(
    "channel",
    expect.stringContaining("think hard"),
    [first.pubkey],
    [],
  );
});

it("sends channel messages and thread replies through real form and keyboard events", async () => {
  const h = mount();
  await h.user.type(h.input(), "channel draft");
  await h.user.click(screen.getByRole("button", { name: "Send message" }));
  expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
    "channel",
    "channel draft",
    [],
    [],
  );
  expect(h.messages.reply).not.toHaveBeenCalled();
  h.retarget({ threadRootId: "root" });
  await h.user.type(h.input(), "thread draft");
  await h.user.keyboard("{Shift>}{Enter}{/Shift}");
  expect(h.input()).toHaveValue("thread draft\n");
  // This checks the composition guard, not native IME behavior.
  fireEvent.keyDown(h.input(), { key: "Enter", isComposing: true });
  expect(h.messages.reply).not.toHaveBeenCalled();
  await h.user.keyboard("{Enter}");
  expect(h.messages.reply).toHaveBeenCalledExactlyOnceWith(
    "channel",
    "root",
    "thread draft\n",
    [],
    [],
  );
  expect(h.messages.send).toHaveBeenCalledTimes(1);
  expect(h.onSend.mock.calls).toEqual([["channel-id"], ["reply-id"]]);
  expect(h.input()).toHaveValue("");
});

it("previews a draft's links for renderers that opt in and sends a removed one asking for no preview", async () => {
  const web = {
    id: "web",
    key: "test/web",
    pluginId: "test",
    revision: "1",
    title: "Web",
    order: 100,
    drafts: true,
    matches: (url: string) => url.startsWith("https://"),
    component: ({ url, dismiss }) => (
      <button type="button" onClick={() => void dismiss?.()}>
        Remove {url}
      </button>
    ),
  } as Contribution<LinkPreviewRenderer>;
  const approvals = {
    id: "approvals",
    key: "test/approvals",
    pluginId: "test",
    revision: "1",
    title: "Approvals",
    matches: (url: string) => url.startsWith("https://approve.example/"),
    component: () => <button type="button">Approve</button>,
  } as Contribution<LinkPreviewRenderer>;
  const noTools: readonly Contribution<ComposerTool>[] = [];
  const noInline: readonly Contribution<InlineRenderer>[] = [];
  const previews = [web, approvals];
  const h = mount({
    extensions: {
      tools: { snapshot: () => noTools, subscribe: () => () => {} },
      inline: { snapshot: () => noInline, subscribe: () => () => {} },
      linkPreviews: { snapshot: () => previews, subscribe: () => () => {} },
    },
  });
  await h.user.type(
    h.input(),
    "see https://example.com/a and https://approve.example/1 now",
  );
  await h.user.click(
    await screen.findByRole("button", {
      name: "Remove https://example.com/a",
    }),
  );
  // The approvals card waits for the sent message, and the web card behind it
  // doesn't stand in for it.
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  expect(h.input()).toHaveValue(
    "see <https://example.com/a> and https://approve.example/1 now",
  );
  expect(h.input()).toHaveFocus();
  expect(screen.queryByRole("button", { name: /^Remove/ })).toBeNull();
  await h.user.click(screen.getByRole("button", { name: "Send message" }));
  expect(h.messages.send).toHaveBeenCalledExactlyOnceWith(
    "channel",
    "see <https://example.com/a> and https://approve.example/1 now",
    [],
    [],
  );
});
