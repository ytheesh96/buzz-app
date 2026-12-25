// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ChannelLifecycleUnconfirmed } from "../../features/relay/channel-lifecycle";
import type {
  ChannelList,
  ChannelSummary,
} from "../../features/relay/contracts";
import type { RelaySession } from "../../features/relay/session";
import { JoinableChannels } from "./JoinableChannels";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

type Open = Pick<
  ChannelSummary,
  "id" | "name" | "description" | "channelType" | "archived" | "autoJoin"
>;
const open = (name: string, more: Partial<Open> = {}): Open => ({
  id: `id-${name}`,
  name,
  channelType: "stream",
  ...more,
});
const ready = (channels: Partial<ChannelSummary>[] = []): ChannelList => ({
  status: "ready",
  channels: channels.map((channel, index) => ({
    id: `joined-${index}`,
    name: `Joined ${index}`,
    ...channel,
  })),
});

function setup({ list = ready(), available = true } = {}) {
  let directory: readonly Open[] = [];
  let complete = false;
  let settle = deferred<{ partial: boolean }>();
  const listeners = new Set<() => void>();
  const readDirectory = vi.fn(() => settle.promise);
  const resolve = vi.fn(async (_ids: readonly string[]) => {});
  const get = vi.fn((id: string) =>
    directory.find((channel) => channel.id === id),
  );
  const run = vi.fn(async (_action: string, _id: string) => {});
  const session = {
    channels: {
      readDirectory,
      resolve,
      get,
      browseDirectory: () => directory,
      directoryComplete: () => complete,
      subscribeDirectory: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    channelLifecycle: { available, run },
  } as unknown as RelaySession;
  const onJoin = vi.fn();
  const onJoined = vi.fn();
  const page = (current: ChannelList) => (
    <JoinableChannels
      session={session}
      list={current}
      onJoin={onJoin}
      onJoined={onJoined}
    />
  );
  const view = render(page(list));
  const names = () =>
    screen
      .getAllByRole("button", { name: /^Join / })
      .map((button) => button.getAttribute("aria-label")?.slice(5));
  return {
    readDirectory,
    resolve,
    get,
    run,
    onJoin,
    onJoined,
    names,
    view,
    show: (next: ChannelList) => view.rerender(page(next)),
    /** A page of a read still under way, or its end. */
    land: (channels: readonly Open[], done = true) =>
      act(async () => {
        directory = channels;
        complete = done;
        for (const listener of listeners) listener();
        if (done) settle.resolve({ partial: false });
      }),
    fail: () =>
      act(async () => {
        settle.reject(new Error("Relay is unavailable"));
        settle = deferred();
      }),
    /** An access change empties the directory. */
    forget: () => {
      directory = [];
      complete = false;
      settle = deferred();
    },
  };
}
const TODAY = "Select a channel to read it.";

it.each([
  ["a channel", ready([{ channelType: "stream" }])],
  ["a direct message", ready([{ channelType: "dm" }])],
  ["a channel whose details are still loading", ready([{}])],
  ["a list that may be incomplete", { ...ready(), coverage: "partial" }],
] as [string, ChannelList][])(
  "with %s it shows what it always did, and asks the relay nothing",
  (_name, list) => {
    const f = setup({ list });
    expect(f.view.container).toHaveTextContent(TODAY);
    expect(f.readDirectory).not.toHaveBeenCalled();
  },
);

it("says nothing and asks nothing until the viewer's own channels are known", () => {
  const f = setup({ list: { ...ready(), status: "loading" } });
  expect(f.view.container).toBeEmptyDOMElement();
  expect(f.readDirectory).not.toHaveBeenCalled();
  f.show(ready());
  expect(screen.queryByText(TODAY)).toBeNull();
  expect(f.readDirectory).toHaveBeenCalled();
});

it("asks nothing where channels can't be joined", () => {
  const f = setup({ available: false });
  expect(f.view.container).toHaveTextContent(TODAY);
  expect(f.readDirectory).not.toHaveBeenCalled();
});

it("counts Solo chats, huddle rooms and archived channels as no channel", () => {
  const f = setup({
    list: ready([
      { channelType: "solo" },
      { channelType: "stream", huddle: true },
      { channelType: "stream", archived: true },
    ]),
  });
  expect(f.readDirectory).toHaveBeenCalled();
});

it("shows nothing about channels until the relay answers, then the list", async () => {
  vi.useFakeTimers();
  const f = setup();
  expect(f.view.container).toHaveTextContent("");
  expect(screen.queryByRole("heading")).toBeNull();
  // A slow answer says what it is waiting for, never that there are none.
  act(() => vi.advanceTimersByTime(1_000));
  expect(screen.getByRole("status")).toHaveTextContent(
    "Looking for channels you can join…",
  );
  await f.land([open("general", { description: "News" })], false);
  expect(
    screen.getByRole("region", { name: "Channels you can join" }),
  ).toBeVisible();
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.getByText("News")).toBeVisible();
  // A narrow window hides + with the sidebar, so the text never names it.
  expect(f.view.container).not.toHaveTextContent("+");
  await f.land([open("general"), open("recipes")]);
  expect(f.names()).toEqual(["general", "recipes"]);
});

it("leaves out archived channels, Solo chats and channels the viewer is in", async () => {
  const f = setup({
    list: ready([{ id: "id-old", channelType: "stream", archived: true }]),
  });
  await f.land([
    open("general"),
    open("gone", { archived: true }),
    open("chat", { channelType: "solo" }),
    open("old"),
    // An open system or workflow channel: the directory leaves its type out.
    { id: "id-app-data", name: "app-data" },
    open("ideas", { channelType: "forum" }),
  ]);
  expect(f.names()).toEqual(["general", "ideas"]);
});

it("says so when there is nothing to join", async () => {
  const f = setup();
  await f.land([]);
  expect(
    screen.getByRole("heading", { name: "No channels to join yet" }),
  ).toBeVisible();
  expect(screen.queryByRole("button")).toBeNull();
  expect(f.view.container).not.toHaveTextContent("+");
});

it("offers to try again when the list can't be read", async () => {
  const user = userEvent.setup();
  const f = setup();
  await f.fail();
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Couldn’t load the channels you can join",
  );
  const before = f.readDirectory.mock.calls.length;
  await user.click(screen.getByRole("button", { name: "Try again" }));
  expect(f.readDirectory).toHaveBeenCalledTimes(before + 1);
  expect(screen.queryByRole("alert")).toBeNull();
  await f.land([open("general")]);
  expect(f.names()).toEqual(["general"]);
});

it("reads the list again when an access change empties it", async () => {
  const f = setup();
  await f.land([open("general")]);
  const before = f.readDirectory.mock.calls.length;
  f.forget();
  f.show(ready([{ channelType: "solo" }]));
  await waitFor(() =>
    expect(f.readDirectory.mock.calls.length).toBeGreaterThan(before),
  );
  await f.land([open("recipes")]);
  expect(f.names()).toEqual(["recipes"]);
});

it("puts the default channel first, or general while none is flagged", async () => {
  const f = setup();
  const rest = Array.from({ length: 6 }, (_, i) => open(`room-${i}`));
  await f.land([...rest, open("general")]);
  expect(f.names()[0]).toBe("general");
  expect(f.names().slice(1)).toEqual(rest.slice(0, 5).map(({ name }) => name));
  await f.land([open("general"), ...rest, open("start", { autoJoin: true })]);
  expect(f.names().slice(0, 2)).toEqual(["start", "general"]);
});

it("shows six at first, and Show more moves focus to the first new one", async () => {
  const user = userEvent.setup();
  const f = setup();
  await f.land(Array.from({ length: 9 }, (_, i) => open(`room-${i}`)));
  expect(f.names()).toHaveLength(6);
  screen.getByRole("button", { name: "Show more" }).focus();
  await user.keyboard("{Enter}");
  expect(f.names()).toHaveLength(9);
  expect(screen.getByRole("button", { name: "Join room-6" })).toHaveFocus();
  expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
});

it("joins one channel at a time from the keyboard and hands it to the page", async () => {
  const user = userEvent.setup();
  const f = setup();
  const joining = deferred<void>();
  f.run.mockReturnValueOnce(joining.promise);
  await f.land([open("general"), open("recipes")]);
  await user.tab();
  const general = screen.getByRole("button", { name: "Join general" });
  expect(general).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(f.onJoin).toHaveBeenCalledExactlyOnceWith("id-general");
  expect(general).toHaveAttribute("aria-busy", "true");
  expect(general).toHaveFocus();
  await user.click(screen.getByRole("button", { name: "Join recipes" }));
  await waitFor(() =>
    expect(f.run).toHaveBeenCalledExactlyOnceWith("join", "id-general"),
  );
  // Membership can arrive first: the list stays until the page opens it.
  f.show(ready([{ id: "id-general", channelType: "stream" }]));
  expect(screen.queryByText(TODAY)).toBeNull();
  await act(async () => joining.resolve());
  expect(f.onJoined).toHaveBeenCalledExactlyOnceWith("id-general");
});

it("opens nothing itself once the page has moved on", async () => {
  const user = userEvent.setup();
  const f = setup();
  const joining = deferred<void>();
  f.run.mockReturnValueOnce(joining.promise);
  await f.land([open("general")]);
  await user.click(screen.getByRole("button", { name: "Join general" }));
  f.view.unmount();
  await act(async () => joining.resolve());
  expect(f.onJoined).not.toHaveBeenCalled();
});

it.each([
  [new Error("offline"), "Couldn’t join this channel. Try again."],
  [
    new ChannelLifecycleUnconfirmed("timeout"),
    "You may have joined, but it isn’t confirmed yet. Try again to check.",
  ],
])("says when a join fails, and can try again (%s)", async (error, text) => {
  const user = userEvent.setup();
  const f = setup();
  f.run.mockRejectedValueOnce(error);
  await f.land([open("general"), open("recipes")]);
  const join = screen.getByRole("button", { name: "Join general" });
  await user.click(join);
  expect(await screen.findByRole("alert")).toHaveTextContent(text);
  expect(f.onJoined).not.toHaveBeenCalled();
  expect(join).toHaveFocus();
  await user.click(join);
  await waitFor(() => expect(f.onJoined).toHaveBeenCalledOnce());
  expect(screen.queryByRole("alert")).toBeNull();
});

it.each([
  ["deleted or made private", undefined],
  ["archived", open("general", { archived: true })],
  ["turned into a Solo chat", open("general", { channelType: "solo" })],
  ["turned into a system channel", open("general", { channelType: "system" })],
])("sends no join for a channel %s meanwhile", async (_name, now) => {
  const user = userEvent.setup();
  const f = setup();
  await f.land([open("general"), open("recipes")]);
  f.get.mockReturnValueOnce(now);
  await user.click(screen.getByRole("button", { name: "Join general" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "This channel can’t be joined any more.",
  );
  expect(f.resolve).toHaveBeenCalledWith(["id-general"]);
  expect(f.run).not.toHaveBeenCalled();
  const region = screen.getByRole("region");
  expect(
    within(region).getByRole("button", { name: "Join general" }),
  ).toHaveAttribute("aria-disabled", "true");
  expect(
    within(region).getByRole("button", { name: "Join recipes" }),
  ).toBeEnabled();
});
