// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import type { RelaySession } from "../../features/relay/session";
import type { InboxItem, InboxSnapshot } from "../../features/relay/inbox";
import { useWaitingChannels } from "./SidebarUnreadsFirst";

function unreadStore() {
  let inbox: InboxSnapshot = {
    status: "ready",
    items: [],
    freshness: "observed",
  };
  const listeners = new Set<() => void>();
  return {
    unread: {
      inbox: () => inbox,
      rowInbox: () => inbox,
      subscribeRowInbox(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    } as unknown as RelaySession["unread"],
    set(waiting: readonly (string | Partial<InboxItem>)[]) {
      inbox = {
        ...inbox,
        items: waiting.map(
          (entry) =>
            (typeof entry === "string"
              ? {
                  channelId: entry,
                  target: { kind: "channel", channelId: entry },
                  thread: false,
                  unreadCount: 1,
                }
              : { unreadCount: 1, ...entry }) as InboxItem,
        ),
      };
      for (const listener of listeners) listener();
    },
  };
}

it("holds the open conversation after it's read, until it's muted", () => {
  const store = unreadStore();
  store.set(["a", "b"]);
  const { result, rerender } = renderHook(
    ({ muted }) => useWaitingChannels(store.unread, muted, "a"),
    { initialProps: { muted: [] as string[] } },
  );
  expect([...result.current]).toEqual(["a", "b"]);
  // Reading the open conversation doesn't pull it out from under you.
  act(() => store.set(["b"]));
  rerender({ muted: [] });
  expect(result.current.has("a")).toBe(true);
  // Muting it while it's open gives up its place.
  rerender({ muted: ["a"] });
  expect([...result.current]).toEqual(["b"]);
});

it("keeps the open conversation in place when a message arrives in it", () => {
  const store = unreadStore();
  store.set(["b"]);
  const { result } = renderHook(() =>
    useWaitingChannels(store.unread, [], "a"),
  );
  expect([...result.current]).toEqual(["b"]);
  // A message in the open conversation, before it's read, doesn't lift it.
  act(() => store.set(["a", "b"]));
  expect([...result.current]).toEqual(["b"]);
});

it("keeps muted channels with followed threads or mentions in Unreads first and holds them while open", () => {
  const store = unreadStore();
  store.set([
    {
      channelId: "muted-thread",
      target: { kind: "thread", channelId: "muted-thread", rootId: "r1" },
      thread: true,
    },
    {
      channelId: "muted-dm",
      target: { kind: "channel", channelId: "muted-dm" },
      thread: false,
    },
  ]);
  const muted = ["muted-thread", "muted-dm"];
  const { result, rerender } = renderHook(
    ({ open }) => useWaitingChannels(store.unread, muted, open),
    { initialProps: { open: "other" as string | undefined } },
  );
  expect([...result.current]).toEqual(["muted-thread"]);
  // Opening the muted channel and reading its thread holds its place until you leave.
  rerender({ open: "muted-thread" });
  expect([...result.current]).toEqual(["muted-thread"]);
  act(() => store.set([]));
  expect([...result.current]).toEqual(["muted-thread"]);
  rerender({ open: "other" });
  expect([...result.current]).toEqual([]);

  // Even when no raw item is unread (read thread, unread root mention), the
  // muted channel still surfaces in Unreads first.
  act(() =>
    store.set([
      {
        channelId: "muted-thread",
        target: { kind: "thread", channelId: "muted-thread", rootId: "r2" },
        thread: true,
        unreadCount: 0,
        manual: false,
        mention: {
          channelId: "muted-thread",
          target: {
            kind: "message",
            channelId: "muted-thread",
            messageId: "r2",
          },
          thread: false,
          mentioned: true,
          unreadCount: 1,
          manual: false,
        } as InboxItem,
      },
    ]),
  );
  expect([...result.current]).toEqual(["muted-thread"]);
});
