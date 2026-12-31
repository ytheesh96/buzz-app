// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  ChannelList,
  ChannelMessage,
  ChannelQueries,
  ChannelSummary,
  Profile,
} from "./contracts";
import type { ProfileQueries } from "./profile-directory";
import { useChannelRoster, useProfiles, useRowProfiles } from "./react";

afterEach(cleanup);

function profiles() {
  let snapshot: ReadonlyMap<string, Profile> = new Map();
  let generation = 0;
  const listeners = new Set<() => void>();
  const retained: (readonly string[] | undefined)[] = [];
  const ensure = vi.fn<ProfileQueries["ensure"]>(async () => {});
  const queries: ProfileQueries = {
    snapshot: () => snapshot,
    subscribe(listener, ids) {
      listeners.add(listener);
      retained.push(ids);
      return () => listeners.delete(listener);
    },
    ensure,
    generation: () => generation,
  };
  return {
    queries,
    listeners,
    retained,
    ensure,
    set(id: string, name?: string) {
      const next = new Map(snapshot);
      if (name) next.set(id, { name } as Profile);
      else next.delete(id);
      snapshot = next;
      for (const listener of listeners) listener();
    },
    purge() {
      snapshot = new Map();
      generation++;
      for (const listener of listeners) listener();
    },
  };
}
const row = (authorId: string) =>
  ({ authorId, mentions: [], participants: [] }) as unknown as ChannelMessage;

it("keeps the selected map while added rows have no loaded profile", () => {
  const source = profiles();
  source.set("a", "Alice");
  const { result, rerender } = renderHook(
    ({ rows }) => useRowProfiles(source.queries, rows),
    { initialProps: { rows: [row("a")] } },
  );
  const first = result.current;
  expect([...first]).toEqual([["a", { name: "Alice" }]]);
  // A page adds an author still loading: same values, same identity.
  rerender({ rows: [row("a"), row("b")] });
  expect(result.current).toBe(first);
  // Its arrival, and a narrower demand, are real changes.
  act(() => source.set("b", "Bob"));
  expect([...result.current.keys()]).toEqual(["a", "b"]);
  const both = result.current;
  rerender({ rows: [row("b")] });
  expect(result.current).not.toBe(both);
  expect([...result.current]).toEqual([["b", { name: "Bob" }]]);
});

it("replaces the seed for swapped authors, updates, removal and a new source", () => {
  const source = profiles();
  source.set("a", "Alice");
  source.set("b", "Bob");
  const { result, rerender, unmount } = renderHook(
    ({ queries, rows }) => useRowProfiles(queries, rows),
    { initialProps: { queries: source.queries, rows: [row("a")] } },
  );
  rerender({ queries: source.queries, rows: [row("b")] });
  expect([...result.current]).toEqual([["b", { name: "Bob" }]]);
  act(() => source.set("b", "Robert"));
  expect([...result.current]).toEqual([["b", { name: "Robert" }]]);
  act(() => source.set("b"));
  expect(result.current.size).toBe(0);
  // Reload it, so the new source missing it is a real change.
  act(() => source.set("b", "Robert"));
  const other = profiles();
  rerender({ queries: other.queries, rows: [row("b")] });
  expect(result.current.size).toBe(0);
  act(() => other.set("b", "Other Bob"));
  expect([...result.current]).toEqual([["b", { name: "Other Bob" }]]);
  // The replaced source no longer drives this view.
  expect(source.listeners.size).toBe(0);
  act(() => source.set("b", "Stale"));
  expect([...result.current]).toEqual([["b", { name: "Other Bob" }]]);
  unmount();
  expect(other.listeners.size).toBe(0);
});

it("ensures selected profiles, ignores fresh arrays with the same ids, and re-ensures after a purge", () => {
  const source = profiles();
  source.set("a", "Alice");
  const { result, rerender } = renderHook(
    ({
      ids,
      ensure,
      reloadOnPurge,
    }: {
      ids: readonly string[];
      ensure?: boolean;
      reloadOnPurge?: boolean;
    }) => useProfiles(source.queries, ids, { ensure, reloadOnPurge }),
    {
      initialProps: { ids: ["a", "", "a"] } as {
        ids: readonly string[];
        ensure?: boolean;
        reloadOnPurge?: boolean;
      },
    },
  );
  const first = result.current;
  expect([...first]).toEqual([["a", { name: "Alice" }]]);
  expect(source.ensure).toHaveBeenCalledTimes(1);
  expect(source.ensure).toHaveBeenLastCalledWith(["a"], "background");

  // Re-rendering with a new array of the same ids neither re-subscribes nor re-ensures.
  rerender({ ids: ["a"] });
  expect(result.current).toBe(first);
  expect(source.ensure).toHaveBeenCalledTimes(1);

  // Adding an unloaded id keeps the map identity until it arrives, then updates.
  rerender({ ids: ["a", "b"] });
  expect(result.current).toBe(first);
  expect(source.ensure).toHaveBeenCalledTimes(2);
  expect(source.ensure).toHaveBeenLastCalledWith(["a", "b"], "background");
  act(() => source.set("b", "Bob"));
  const both = result.current;
  expect([...both.keys()]).toEqual(["a", "b"]);

  // Reordering the same id set neither re-subscribes nor re-ensures.
  rerender({ ids: ["b", "a"] });
  expect(result.current).toBe(both);
  expect(source.ensure).toHaveBeenCalledTimes(2);

  // A purge clears loaded profiles and re-ensures while reloadOnPurge is enabled.
  act(() => source.purge());
  expect(result.current.size).toBe(0);
  expect(source.ensure).toHaveBeenCalledTimes(3);
  expect(source.ensure).toHaveBeenLastCalledWith(["a", "b"], "background");

  // Disabling reloadOnPurge after a prior purge must not trigger an extra read
  // or reload on subsequent purges, while still ensuring newly added ids.
  rerender({ ids: ["a", "b"], reloadOnPurge: false });
  expect(source.ensure).toHaveBeenCalledTimes(3);
  act(() => source.purge());
  expect(source.ensure).toHaveBeenCalledTimes(3);
  rerender({ ids: ["a", "b", "c"], reloadOnPurge: false });
  expect(source.ensure).toHaveBeenCalledTimes(4);
  expect(source.ensure).toHaveBeenLastCalledWith(["a", "b", "c"], "background");

  // Disabling ensure suppresses loading new ids as well as purges.
  rerender({ ids: ["a", "b", "c", "d"], ensure: false });
  act(() => source.purge());
  expect(source.ensure).toHaveBeenCalledTimes(4);

  // A malformed id containing ":" stays intact and is never split into separate ids.
  act(() => {
    source.set("a", "Alice");
    source.set("b", "Bob");
  });
  source.retained.length = 0;
  rerender({ ids: ["a:b"] });
  expect(result.current.size).toBe(0);
  expect(source.ensure).toHaveBeenCalledTimes(5);
  expect(source.ensure).toHaveBeenLastCalledWith(["a:b"], "background");
  expect(source.retained).toContainEqual(["a:b"]);
  expect(source.retained).not.toContainEqual(["a", "b"]);
});

it("supports subset ensuring, retain: false, and registers no listeners when idle", () => {
  const source = profiles();
  source.set("a", "Alice");
  source.set("b", "Bob");
  const { result, rerender, unmount } = renderHook(
    ({
      queries,
      ids,
      ensure,
      retain,
    }: {
      queries: ProfileQueries | null | undefined;
      ids: readonly string[];
      ensure?: boolean | readonly string[] | undefined;
      retain?: boolean | undefined;
    }) => useProfiles(queries, ids, { ensure, retain }),
    {
      initialProps: {
        queries: source.queries,
        ids: [],
        ensure: false,
        retain: true,
      } as {
        queries: ProfileQueries | null | undefined;
        ids: readonly string[];
        ensure?: boolean | readonly string[] | undefined;
        retain?: boolean | undefined;
      },
    },
  );
  // Empty ids register no store listeners and do not call ensure.
  expect(result.current.size).toBe(0);
  expect(source.listeners.size).toBe(0);
  expect(source.ensure).not.toHaveBeenCalled();

  // retain: false with ensure: false subscribes without pinning any ids.
  rerender({
    queries: source.queries,
    ids: ["a", "b"],
    ensure: false,
    retain: false,
  });
  expect([...result.current.keys()]).toEqual(["a", "b"]);
  expect(source.retained).toEqual([undefined]);

  // retain: true pins the selected ids on the subscription.
  source.retained.length = 0;
  rerender({
    queries: source.queries,
    ids: ["a", "b"],
    ensure: false,
    retain: true,
  });
  expect(source.retained).toEqual([["a", "b"]]);

  // A subset ensure observes all ids while only requesting the subset.
  rerender({
    queries: source.queries,
    ids: ["a", "b"],
    ensure: ["a"],
    retain: true,
  });
  expect(source.ensure).toHaveBeenCalledTimes(1);
  expect(source.ensure).toHaveBeenLastCalledWith(["a"], "background");

  // Expanding observed ids without changing the ensure subset does not re-ensure.
  rerender({
    queries: source.queries,
    ids: ["a", "b", "c"],
    ensure: ["a"],
    retain: true,
  });
  expect(source.ensure).toHaveBeenCalledTimes(1);

  // A null source detaches all listeners and returns an empty map.
  rerender({ queries: null, ids: ["a"], ensure: true, retain: true });
  expect(result.current.size).toBe(0);
  expect(source.listeners.size).toBe(0);
  unmount();
});

it("keeps the roster through preview and activity changes only while ready", () => {
  let list: ChannelList = { status: "loading", channels: [] };
  const listeners = new Set<() => void>();
  const queries = {
    list: () => list,
    subscribeList(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ensureList: () => {},
  } as unknown as ChannelQueries;
  const publish = (next: ChannelList) => {
    list = next;
    for (const listener of listeners) listener();
  };
  const { result } = renderHook(() => useChannelRoster(queries));
  const ready = {
    status: "ready" as const,
    channels: [{ id: "c", name: "general", preview: "hi" }],
  };
  act(() => publish(ready));
  expect(result.current).toBe(ready);
  act(() =>
    publish({
      ...ready,
      channels: [
        {
          id: "c",
          name: "general",
          preview: "next",
          lastActivityAt: 2,
          activityKnown: true,
        },
      ],
    }),
  );
  expect(result.current).toBe(ready);
  const renamed = { ...ready, channels: [{ id: "c", name: "renamed" }] };
  act(() => publish(renamed));
  expect(result.current).toBe(renamed);
  // An error retry is a new attempt even with identical fields.
  const failed = { status: "error" as const, channels: [], error: "x" };
  act(() => publish(failed));
  const retried = { ...failed };
  act(() => publish(retried));
  expect(result.current).toBe(retried);
});

it("keeps the roster through a discovery commit that changes no channel unless asked for asOf", () => {
  let list: ChannelList = { status: "loading", channels: [] };
  const listeners = new Set<() => void>();
  const queries = {
    list: () => list,
    subscribeList(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ensureList: () => {},
  } as unknown as ChannelQueries;
  const publish = (next: ChannelList) => {
    list = next;
    for (const listener of listeners) listener();
  };
  let renders = 0;
  let stamped = 0;
  const { result } = renderHook(() => {
    renders++;
    return useChannelRoster(queries);
  });
  renderHook(() => {
    stamped++;
    return useChannelRoster(queries, { asOf: true });
  });
  const channels = [{ id: "c", name: "general" }];
  const first = { status: "ready" as const, channels, asOf: 1, rosterAsOf: 1 };
  act(() => publish(first));
  const before = { renders, stamped };
  // A discovery refresh or complete roster read that changed nothing.
  const refreshed = { ...first, asOf: 2, rosterAsOf: 2 };
  act(() => publish(refreshed));
  expect(result.current).toBe(first);
  expect(renders).toBe(before.renders);
  expect(stamped).toBe(before.stamped + 1);
  // A real change still replaces the snapshot, with the newest stamps.
  const renamed = { ...refreshed, channels: [{ id: "c", name: "renamed" }] };
  act(() => publish({ ...renamed, asOf: 3 }));
  expect(result.current.channels).toBe(renamed.channels);
  expect(result.current.asOf).toBe(3);
});

it("replaces the roster when a channel gains or loses a field that is not activity", () => {
  let list: ChannelList = { status: "loading", channels: [] };
  const listeners = new Set<() => void>();
  const queries = {
    list: () => list,
    subscribeList(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ensureList: () => {},
  } as unknown as ChannelQueries;
  const publish = (next: ChannelList) => {
    list = next;
    for (const listener of listeners) listener();
  };
  const { result } = renderHook(() => useChannelRoster(queries));
  const named = {
    status: "ready" as const,
    channels: [{ id: "c", name: "general", preview: "hi" }],
  };
  act(() => publish(named));
  const described = {
    ...named,
    channels: [{ id: "c", name: "general", preview: "hi", description: "d" }],
  };
  act(() => publish(described));
  expect(result.current).toBe(described);
  const bare = { ...named, channels: [{ id: "c", name: "general" }] };
  act(() => publish(bare));
  expect(result.current).toBe(bare);
  const quiet = {
    ...bare,
    channels: [{ id: "c", name: "general", preview: "later" }],
  };
  act(() => publish(quiet));
  expect(result.current).toBe(bare);
});

it("keeps activity changes with a rank only when the selected channels' ranking changes", () => {
  let list: ChannelList = { status: "loading", channels: [] };
  const listeners = new Set<() => void>();
  const queries = {
    list: () => list,
    subscribeList(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ensureList: () => {},
  } as unknown as ChannelQueries;
  const publish = (next: ChannelList) => {
    list = next;
    for (const listener of listeners) listener();
  };
  const solo = (channel: ChannelSummary) => channel.id !== "x";
  const rank = (channel: ChannelSummary) => channel.lastActivityAt;
  const { result } = renderHook(() =>
    useChannelRoster(queries, { activity: solo, rank }),
  );
  const at = (a: number, b: number, x: number): ChannelList => ({
    status: "ready",
    channels: [
      { id: "a", name: "a", lastActivityAt: a, activityKnown: true },
      { id: "b", name: "b", lastActivityAt: b, activityKnown: true },
      { id: "x", name: "x", lastActivityAt: x, activityKnown: true },
    ],
  });
  const ready = at(2, 1, 0);
  act(() => publish(ready));
  expect(result.current).toBe(ready);
  // The leading chat gets newer, and an unselected channel overtakes both.
  act(() => publish(at(5, 1, 9)));
  expect(result.current).toBe(ready);
  // A tie leaves the order to the caller's tie-break, so it is published.
  const tied = at(5, 5, 9);
  act(() => publish(tied));
  expect(result.current).toBe(tied);
  const broken = at(5, 6, 9);
  act(() => publish(broken));
  expect(result.current).toBe(broken);
  act(() => publish(at(5, 7, 1)));
  expect(result.current).toBe(broken);
  const renamed: ChannelList = {
    ...broken,
    channels: broken.channels.map((channel) =>
      channel.id === "a" ? { ...channel, name: "renamed" } : channel,
    ),
  };
  act(() => publish(renamed));
  expect(result.current).toBe(renamed);
});
