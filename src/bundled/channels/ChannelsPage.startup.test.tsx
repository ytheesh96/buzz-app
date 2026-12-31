// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { Context } from "@deepseek-ai/cordis";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { useMemo, useSyncExternalStore } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { composerDOMFixture } from "../../features/messages/composer-testing";
import { setThreadPlacementPreference } from "../../features/messages/thread-preferences";
import { provideNavigation } from "../../features/navigation/service";
import type {
  ChannelList,
  ChannelSummary,
} from "../../features/relay/contracts";
import type { RelayData, RelaySnapshot } from "../../features/relay/service";
import { createRelaySession } from "../../features/relay/session";
import { keypair, signed } from "../../features/relay/testing";
import { ToastProvider } from "../../shared/design-system/ui/Toast";
import { readView, writeView } from "../../shared/view-state";
import { ChannelsPage } from "./ChannelsPage";

// Stands in for the message list, whose rows need a real layout: one control
// per thread, wired to the page's own thread opening.
vi.mock("../../features/messages/ChannelTimeline", () => ({
  ChannelTimeline: ({
    onOpenThread,
  }: {
    onOpenThread?(messageId: string, rootId: string): void;
  }) =>
    ["a", "b"].map((letter) => (
      <button
        key={letter}
        type="button"
        onClick={() => onOpenThread?.(letter.repeat(64), letter.repeat(64))}
      >
        Open thread {letter}
      </button>
    )),
}));
composerDOMFixture();
const disposers: (() => unknown)[] = [];
afterEach(async () => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  for (const dispose of disposers.splice(0)) await dispose();
  vi.unstubAllGlobals();
});

const empty: readonly never[] = [];
const contribution = { snapshot: () => empty, subscribe: () => () => {} };
const general = "11111111-1111-4111-8111-111111111111";
const saved = "22222222-2222-4222-8222-222222222222";
const other = "33333333-3333-4333-8333-333333333333";

/** Buzz starting: the saved channel list first, then the live connection. */
function startup({ withOther = false } = {}) {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const viewer = keypair();
  const community = "https://test.example";
  const scope = `${community}:${viewer.pubkey}`;
  const owner = createRelaySession(
    {
      viewer: viewer.pubkey,
      relayAuthor: keypair().pubkey,
      scope: community,
      media: () => undefined,
      query: async () => [],
      writer: {
        kinds: [9],
        sign: async (event) => signed(viewer, event),
        publish: async () => {},
      },
    },
    { outboxStorage: { load: () => [], save() {} } },
  );
  const channel = (id: string, name: string): ChannelSummary => ({
    id,
    name,
    channelType: "stream",
    members: [viewer.pubkey],
    viewerRole: "owner",
    owners: [viewer.pubkey],
  });
  const first = channel(general, "General");
  const wanted = channel(saved, "Wanted");
  const cached = withOther ? [first, channel(other, "Other")] : [first];
  let list: ChannelList = { status: "ready", channels: cached };
  const listListeners = new Set<() => void>();
  const session = {
    ...owner.session,
    channels: {
      ...owner.session.channels,
      list: () => list,
      subscribeList: (listener: () => void) => {
        listListeners.add(listener);
        return () => {
          listListeners.delete(listener);
        };
      },
      ensureList() {},
      refreshRoster: async () => true,
      window: (id: string) => window(id),
      ensure() {},
    },
  };
  const windows = new Map<string, object>();
  function window(id: string) {
    let value = windows.get(id);
    if (!value) {
      value = {
        ...owner.session.channels.window(id),
        status: "ready" as const,
        rows: [],
        hasMore: false,
      };
      windows.set(id, value);
    }
    return value as ReturnType<typeof owner.session.channels.window>;
  }
  let snapshot = {
    status: "connecting",
    cached: true,
    generation: 1,
    viewer: viewer.pubkey,
    scope,
    session,
  } as unknown as RelaySnapshot;
  const listeners = new Set<() => void>();
  const relay = {
    snapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    tryAgain() {},
  } as unknown as RelayData;
  const ctx = new Context();
  const host = provideNavigation(ctx);
  disposers.push(
    () => ctx.fiber.dispose(),
    () => owner.dispose(),
  );
  writeView(scope, "selected-channel", saved);
  const navigator = host.navigation;
  void navigator.open({
    version: 1,
    kind: "page",
    pluginId: "buzz.channels",
    pageId: "channels",
  });
  function Page() {
    const { attempt } = useSyncExternalStore(
      navigator.subscribe,
      navigator.snapshot,
    );
    const navigation = useMemo(
      () =>
        host.request(attempt, { valid: () => true, subscribe: () => () => {} })
          .request,
      [attempt],
    );
    return (
      <ToastProvider>
        <ChannelsPage
          relay={relay}
          panels={{
            ui: { Workspace: () => null, useSplit: vi.fn() },
            ...contribution,
            register() {},
            resolve: () => undefined,
            requestOpen: () => false,
            handleOpenRequests: () => () => {},
          }}
          extensions={{ tools: contribution, inline: contribution }}
          navigation={navigation}
          navigator={navigator}
        />
      </ToastProvider>
    );
  }
  const publish = (next: Record<string, unknown>) =>
    act(() => {
      snapshot = { ...snapshot, ...next };
      for (const listener of listeners) listener();
    });
  return {
    navigator,
    open: (channelId: string) =>
      navigator.open({
        version: 1,
        kind: "conversation",
        channelId,
        scope: { viewer: viewer.pubkey, communityOrigin: community },
      }),
    mount: () => render(<Page />),
    saved: () => readView(scope, "selected-channel", undefined),
    target: () => navigator.snapshot().entry.target,
    connect: () => publish({ status: "ready", cached: false, generation: 2 }),
    offline: () => publish({ status: "error", retrying: true }),
    /** The full list, before the saved channel's details are read. */
    listedUnnamed() {
      act(() => {
        list = {
          status: "ready",
          channels: [first, { ...wanted, metadataPending: true }],
          rosterAsOf: 1,
        };
        for (const listener of listListeners) listener();
      });
    },
    listed(wantedToo: boolean) {
      act(() => {
        list = {
          status: "ready",
          channels: wantedToo ? [...cached, wanted] : cached,
          rosterAsOf: 1,
        };
        for (const listener of listListeners) listener();
      });
    },
    failList() {
      act(() => {
        list = { status: "error", channels: [first], error: "offline" };
        for (const listener of listListeners) listener();
      });
    },
  };
}
const composer = (name: string) =>
  screen.findByRole("textbox", { name: `Message #${name}` });

it("never saves the stand-in shown while the saved channel is not yet listed", async () => {
  const f = startup();
  f.mount();
  await composer("General");
  expect(f.saved()).toBe(saved);
  expect(f.navigator.snapshot().status).toBe("opened");
  f.connect();
  await composer("General");
  expect(f.saved()).toBe(saved);
});

it("opens the saved channel once the full list brings it", async () => {
  const f = startup();
  f.mount();
  await composer("General");
  const visits = f.navigator.snapshot().retainedVisits?.length;
  expect(visits).toBeGreaterThan(0);
  f.connect();
  f.listedUnnamed();
  await composer("General");
  expect(f.saved()).toBe(saved);
  f.listed(true);
  await composer("Wanted");
  // The sidebar is free to select the row.
  expect(f.navigator.snapshot().attempt.sidebar).toBeUndefined();
  expect(f.saved()).toBe(saved);
  expect(f.target()).toMatchObject({ kind: "conversation", channelId: saved });
  // The stand-in's own visit was replaced, not added to.
  expect(f.navigator.snapshot().retainedVisits).toHaveLength(visits ?? 0);
});

it.each(["pointerDown", "keyDown", "wheel"] as const)(
  "stays on a stand-in in use (%s) and keeps the saved choice",
  async (input) => {
    const f = startup();
    f.mount();
    fireEvent[input](await composer("General"));
    f.connect();
    f.listed(true);
    await composer("General");
    expect(
      screen.queryByRole("textbox", { name: "Message #Wanted" }),
    ).toBeNull();
    expect(f.saved()).toBe(saved);
    expect(f.target()).toMatchObject({ channelId: general });
  },
);

it("adopts the stand-in once the full list lacks the saved channel", async () => {
  const f = startup();
  f.mount();
  await composer("General");
  f.connect();
  f.listed(false);
  await composer("General");
  expect(f.saved()).toBe(general);
  expect(f.target()).toMatchObject({
    kind: "conversation",
    channelId: general,
  });
});

it.each(["offline", "failList"] as const)(
  "shows a usable channel and keeps the saved choice (%s)",
  async (failure) => {
    const f = startup();
    f.mount();
    await composer("General");
    if (failure === "failList") f.connect();
    f[failure]();
    await composer("General");
    expect(f.saved()).toBe(saved);
    expect(f.navigator.snapshot().status).toBe("opened");
  },
);

it("saves a channel the person opens from a stand-in", async () => {
  const f = startup();
  f.mount();
  await composer("General");
  act(() => {
    void f.open(general);
  });
  await composer("General");
  expect(f.saved()).toBe(general);
});

it("opens Members over a stand-in without saving it", async () => {
  const f = startup();
  f.mount();
  await composer("General");
  const members = screen.getByRole("button", {
    name: "Manage members of General",
  });
  fireEvent.pointerDown(members);
  fireEvent.click(members);
  expect(f.target()).toMatchObject({ channelId: general, panel: "members" });
  act(() => f.navigator.back());
  f.connect();
  f.listed(true);
  await composer("General");
  expect(f.target()).not.toHaveProperty("panel");
  expect(f.saved()).toBe(saved);
});

it.each([false, true])(
  "goes Back to the stand-in and saves it after another channel (used: %s)",
  async (used) => {
    const f = startup({ withOther: true });
    f.mount();
    const shown = await composer("General");
    if (used) fireEvent.pointerDown(shown);
    act(() => {
      void f.open(other);
    });
    await composer("Other");
    act(() => f.navigator.back());
    await composer("General");
    expect(f.target()).toMatchObject({ channelId: general });
    expect(f.saved()).toBe(general);
  },
);

it("keeps the saved choice through threads opened in a stand-in and Back", async () => {
  // Thread tabs: each thread is a visit of its own, so Back passes through one.
  setThreadPlacementPreference("side");
  const f = startup();
  f.mount();
  await composer("General");
  for (const name of ["Open thread a", "Open thread b"]) {
    const thread = screen.getByRole("button", { name });
    fireEvent.pointerDown(thread);
    fireEvent.click(thread);
  }
  expect(f.target()).toMatchObject({ messageId: "b".repeat(64) });
  expect(f.saved()).toBe(saved);
  act(() => f.navigator.back());
  // Browser history moves asynchronously.
  await vi.waitFor(() =>
    expect(f.target()).toMatchObject({ messageId: "a".repeat(64) }),
  );
  await composer("General");
  expect(f.saved()).toBe(saved);
});

it("keeps the saved choice when an inline thread in a stand-in moves to the side panel", async () => {
  setThreadPlacementPreference("inline");
  // The sheet opens only over a composer with a box, which jsdom never draws.
  vi.spyOn(Element.prototype, "getClientRects").mockReturnValue([
    new DOMRect(),
  ] as unknown as DOMRectList);
  const f = startup();
  f.mount();
  await composer("General");
  const thread = screen.getByRole("button", { name: "Open thread a" });
  fireEvent.pointerDown(thread);
  fireEvent.click(thread);
  expect(f.target()).toMatchObject({ inline: "a".repeat(64) });
  fireEvent.click(
    await screen.findByRole("button", { name: "Move to side panel" }),
  );
  await vi.waitFor(() =>
    expect(f.target()).not.toHaveProperty("inline", "a".repeat(64)),
  );
  expect(f.saved()).toBe(saved);
  f.listed(true);
  expect(f.saved()).toBe(saved);
});
