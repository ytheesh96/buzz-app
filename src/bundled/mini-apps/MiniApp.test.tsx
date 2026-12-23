// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { RelayData } from "../../features/relay/service";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: vi.fn(() => true),
  invoke: vi.fn(),
  Channel: class {
    constructor(public onmessage: (event: unknown) => void) {}
  },
}));

const CODE = "<title>Dilution</title><p>hello</p>";
/** What Buzz's native side says of the running app. */
let say: ((event: object) => void) | undefined;
let next = 0;
class Watcher {
  observe() {}
  disconnect() {}
}
vi.stubGlobal("ResizeObserver", Watcher);
vi.stubGlobal("IntersectionObserver", Watcher);
vi.stubGlobal(
  "ImageData",
  class {
    data = new Uint8ClampedArray(4);
  },
);
vi.stubGlobal("buzzFrameCopy", () => true);
// jsdom has no layout.
HTMLElement.prototype.checkVisibility = () => true;
vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
HTMLCanvasElement.prototype.toBlob = () => {};
/** What the session shows of the message, and how it says that changed. */
type Event = {
  id: string;
  kind: number;
  pubkey: string;
  content?: string;
  tags?: string[][];
};
let events: Event[] = [];
/** Whether the relay has answered what withdraws an edit. */
let answered = true;
let changed = () => {};
const profiles = new Map([["p", { name: "Scout" }]]);
const choices = { identities: [] };
const session = {
  profiles: {
    snapshot: () => profiles,
    subscribe: () => () => {},
    owner: (agent: string) => (agent === "p" ? "owner" : undefined),
  },
  agentChoices: { snapshot: () => choices, subscribe: () => () => {} },
  names: { resolve: (_: string, name: string) => name },
  media: () => undefined,
  observe: (
    filters: { ids?: string[]; kinds?: number[]; "#e"?: string[] }[],
  ) => ({
    snapshot: () => ({
      status: answered ? "ready" : "loading",
      events: events.filter((event) =>
        filters.some(
          (filter) =>
            filter.ids?.includes(event.id) ||
            (filter.kinds?.includes(event.kind) &&
              event.tags?.some(
                ([name, id]) =>
                  name === "e" && id && filter["#e"]?.includes(id),
              )),
        ),
      ),
    }),
    subscribe(listener: () => void) {
      changed = listener;
      return () => {};
    },
    refresh: async () => {},
    dispose() {},
  }),
};
const shot = { session };
const relay = {
  snapshot: () => shot,
  subscribe: () => () => {},
} as unknown as RelayData;

async function card(
  code = CODE,
  refusal: string | null = null,
  messageId?: string,
) {
  vi.mocked(isTauri).mockReturnValue(true);
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "mini_app_available") return refusal;
    if (command === "mini_app_run") {
      const { onEvent } = args as {
        onEvent: { onmessage(event: object): void };
      };
      say = (event) => act(() => onEvent.onmessage(event));
      return ++next;
    }
    if (command === "mini_app_stop") say?.({ kind: "ended", why: "stopped" });
    return undefined;
  });
  const { MiniApp } = await import("./MiniApp");
  const { LinkMessageIdContext } = await import(
    "../../features/conversation/LinkLabelContext"
  );
  const view = render(
    <LinkMessageIdContext value={messageId}>
      <MiniApp code={code} relay={relay} />
    </LinkMessageIdContext>,
  );
  await act(async () => {});
  return view;
}
const runs = () =>
  vi.mocked(invoke).mock.calls.filter(([name]) => name === "mini_app_run");

const button = (name: string) => screen.getByRole("button", { name });
async function choose(name: string) {
  await userEvent.click(button("More"));
  await userEvent.click(await screen.findByRole("menuitem", { name }));
}
/** Runs it, up to its first picture. */
async function runIt() {
  await userEvent.click(button("Run"));
  say?.({ kind: "height", height: 300 });
  say?.({ kind: "frame", w: 640, h: 300, x: 0, y: 0, dw: 640, dh: 300 });
}

beforeEach(() => vi.resetModules());
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it("runs nothing until Run, then stops on Stop", async () => {
  await card();
  expect(screen.getByText("Dilution")).toBeVisible();
  expect(runs()).toHaveLength(0);
  await runIt();
  expect(runs()).toHaveLength(1);
  expect(runs()[0]?.[1]).toHaveProperty("html", expect.stringContaining(CODE));
  await userEvent.click(button("Stop"));
  expect(invoke).toHaveBeenCalledWith("mini_app_stop", { id: next });
  expect(button("Run")).toBeVisible();
});

it("says why an app ended by itself and offers Run again", async () => {
  await card();
  await runIt();
  say?.({ kind: "stuck", stuck: true });
  expect(screen.getByRole("status")).toHaveTextContent("Not responding");
  say?.({ kind: "ended", why: "memory" });
  expect(screen.getByRole("status")).toHaveTextContent("too much memory");
  expect(button("Run")).toBeVisible();
});

it("moves to a window that says who it's from, and back", async () => {
  events = [{ id: "m", kind: 9, pubkey: "p" }];
  await card(CODE, null, "m");
  await runIt();
  await choose("Open in separate window");
  expect(invoke).toHaveBeenCalledWith("mini_app_float", {
    id: next,
    view: expect.objectContaining({ title: "Dilution", from: "Scout" }),
  });
  say?.({ kind: "away" });
  await userEvent.click(button("Bring back"));
  expect(invoke).toHaveBeenCalledWith("mini_app_put_back", { id: next });
  say?.({ kind: "here", w: 640, h: 300, height: 300, sides: 0 });
  expect(button("Stop")).toBeVisible();
  expect(runs()).toHaveLength(1);
});

it("keeps the code out of sight until it is asked for", async () => {
  await card();
  const { Large } = await import("./Large");
  render(<Large />);
  expect(screen.queryByText(CODE)).toBeNull();
  await runIt();
  expect(screen.queryByText(CODE)).toBeNull();
  await choose("View code");
  // Over Buzz, so none of the app's buttons can lie on it.
  const viewer = screen.getByRole("dialog", { name: "Code of Dilution" });
  expect(viewer).toHaveTextContent(CODE);
  expect(
    within(viewer).getByRole("button", { name: "Copy code" }),
  ).toBeVisible();
  expect(within(viewer).queryByRole("button", { name: "Stop" })).toBeNull();
  await userEvent.keyboard("{Escape}");
  expect(screen.queryByText(CODE)).toBeNull();
  expect(button("Stop")).toBeInTheDocument();
  expect(invoke).not.toHaveBeenCalledWith("mini_app_stop", expect.anything());
});

it("opens over Buzz and comes back as it was, by Escape from the app too", async () => {
  events = [{ id: "m", kind: 9, pubkey: "p" }];
  await card(CODE, null, "m");
  await runIt();
  const { Large } = await import("./Large");
  render(<Large />);
  const { snapshot } = await import("./runner");
  for (const close of [
    () => userEvent.keyboard("{Escape}"),
    () => userEvent.click(button("Close fullscreen viewer")),
  ]) {
    await userEvent.click(button("Open large"));
    const viewer = screen.getByRole("dialog", { name: "Dilution" });
    expect(viewer).toHaveTextContent("Mini app from Scout");
    // One place at a time.
    const app = screen.getByRole("textbox", { hidden: true });
    expect(viewer).toContainElement(app);
    await vi.waitFor(() => expect(app).toHaveFocus());
    await userEvent.keyboard("a");
    // Its height there says nothing of the message.
    say?.({ kind: "height", height: 900 });
    expect(snapshot().running[0]?.height).toBe(300);
    say?.({ kind: "height", height: 300 });
    await close();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(button("Open large")).toBeInTheDocument();
  }
  expect(told()).toContain("key 30 1 0");
  expect(told().filter((line) => line.startsWith("key 1 "))).toEqual([]);
  expect(runs()).toHaveLength(1);
  expect(invoke).not.toHaveBeenCalledWith("mini_app_stop", expect.anything());
  // Stop there ends it, and the message says so.
  await userEvent.click(button("Open large"));
  const viewer = screen.getByRole("dialog");
  await userEvent.click(within(viewer).getByRole("button", { name: "Stop" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("status")).toHaveTextContent("Stopped");
  expect(button("Run")).toBeVisible();
});

/** Everything the app was told. */
const told = () =>
  vi
    .mocked(invoke)
    .mock.calls.filter(([name]) => name === "mini_app_order")
    .map(([, args]) => args as { id: number; lines: string[] })
    .flatMap(({ id, lines }) => (id === next ? lines : []));
const wait = (ms: number) =>
  act(async () => {
    await new Promise((done) => setTimeout(done, ms));
  });
/** Opens a running app of message "m" large, with the keyboard in it. */
async function openLarge() {
  events = [{ id: "m", kind: 9, pubkey: "p" }];
  await card(CODE, null, "m");
  await runIt();
  const { Large } = await import("./Large");
  render(<Large />);
  await userEvent.click(button("Open large"));
  await vi.waitFor(() =>
    expect(screen.getByRole("textbox", { hidden: true })).toHaveFocus(),
  );
  return screen.getByRole("dialog");
}

it("lets go of the keyboard on Escape, and is never hidden on the way", async () => {
  // All of it is in view, wherever it is.
  const place = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(0, 0, 640, 300));
  onTestFinished(() => place.mockRestore());
  await openLarge();
  await userEvent.keyboard("{w>}{Escape}");
  await wait(600);
  expect(told().filter((line) => /^(key|blur)/.test(line))).toEqual([
    "key 17 1 0",
    "key 17 0 0",
    "blur",
  ]);
  expect(told()).not.toContain("hide");
});

it.each([
  ["memory", "too much memory"],
  ["deleted", "deleted or edited"],
])("stays open and says why when it ends by itself: %s", async (how, why) => {
  const viewer = await openLarge();
  if (how === "memory") say?.({ kind: "ended", why: "memory" });
  else {
    events = [{ id: "d", kind: 5, pubkey: "p", tags: [["e", "m"]] }];
    act(changed);
  }
  expect(viewer).toBeInTheDocument();
  const words = within(viewer).getByText(why, { exact: false });
  // What the reader still types is for no button.
  expect(words).toHaveFocus();
  expect(viewer).toHaveTextContent("Mini app from Scout");
  expect(within(viewer).queryByRole("button", { name: "Stop" })).toBeNull();
  await userEvent.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(button("Run")).toBeVisible();
});

it("keeps the keyboard when the pointer crosses the app's other copy", async () => {
  const place = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(0, 0, 640, 300));
  const { setPointerCapture } = HTMLCanvasElement.prototype;
  HTMLCanvasElement.prototype.setPointerCapture = () => {};
  onTestFinished(() => {
    place.mockRestore();
    HTMLCanvasElement.prototype.setPointerCapture = setPointerCapture;
  });
  events = [{ id: "m", kind: 9, pubkey: "p" }];
  const list = await card(CODE, null, "m");
  await runIt();
  const thread = await card(CODE, null, "m");
  const at = ({ container }: typeof list, kind: string) =>
    container
      .querySelector("textarea")
      ?.previousElementSibling?.dispatchEvent(
        new MouseEvent(kind, { bubbles: true, cancelable: true }),
      );
  /** What of the keyboard the app hears while `act` goes on. */
  const heard = async (act: () => void, key: string) => {
    const from = told().length;
    act();
    await userEvent.keyboard(key);
    await wait(20);
    return told()
      .slice(from)
      .filter((line) => /^(key \d+ 1|focus|blur)/.test(line));
  };
  const click = () => {
    at(thread, "pointermove");
    at(thread, "pointerdown");
    at(thread, "pointerup");
  };
  expect(await heard(click, "a")).toEqual(["focus", "key 30 1 0"]);
  const cross = () => {
    at(list, "pointermove");
    at(thread, "pointermove");
  };
  expect(await heard(cross, "b")).toEqual(["blur", "focus", "key 48 1 0"]);
  // It has it already, so it isn't told twice.
  expect(await heard(click, "c")).toEqual(["key 46 1 0"]);
  // The pointer may also stay there, or go on to something else.
  expect(await heard(() => at(list, "pointermove"), "d")).toEqual([
    "blur",
    "focus",
    "key 32 1 0",
  ]);
});

it.each([
  ["a key", "list"],
  ["the way back to Buzz", "list"],
  ["a key", "none"],
])(
  "changes hands at most once when a copy out of sight gets %s, and another is seen: %s",
  async (how, other) => {
    let away: Element[] = [];
    const place = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        const out = away.some((node) => node.contains(this));
        return new DOMRect(0, out ? 5000 : 0, 640, 300);
      });
    onTestFinished(() => void place.mockRestore());
    events = [{ id: "m", kind: 9, pubkey: "p" }];
    const list = await card(CODE, null, "m");
    await runIt();
    const thread = await card(CODE, null, "m");
    const keys = thread.container.querySelector("textarea");
    /** What the app hears of its sight and keyboard. */
    const heard = async (act: () => unknown, ms = 20) => {
      const from = told().length;
      await act();
      await wait(ms);
      return told()
        .slice(from)
        .filter((line) => /^(key|focus|blur|show|hide)/.test(line));
    };
    expect((await heard(() => keys?.focus())).at(-1)).toBe("focus");
    // The thread scrolls it away, then the list may do so too.
    away = [thread.container];
    expect(await heard(() => {}, 300)).toContain("blur");
    if (other === "none") away.push(list.container);
    await wait(300);
    const said = await heard(() => {
      if (how === "a key") return userEvent.keyboard("a");
      keys?.dispatchEvent(new FocusEvent("blur"));
      keys?.dispatchEvent(new FocusEvent("focus"));
    });
    expect(said.length).toBeLessThan(6);
    // It can't have the keyboard for good without being told when it loses it.
    expect(said.lastIndexOf("focus")).toBeLessThanOrEqual(
      said.lastIndexOf("blur"),
    );
    // Seen again, it has the keyboard again, and no key is still down.
    away = [];
    expect(await heard(() => {}, 300)).toContain("focus");
    expect(await heard(() => userEvent.keyboard("b"))).toEqual([
      "key 48 1 0",
      "key 48 0 0",
    ]);
    expect(await heard(() => keys?.blur())).toEqual(["blur"]);
  },
);

it("never hands an app on without end, whatever its views say", async () => {
  events = [{ id: "m", kind: 9, pubkey: "p" }];
  const card_ = await card(CODE, null, "m");
  await runIt();
  const { attach, snapshot } = await import("./runner");
  const key = snapshot().running[0]?.key ?? 0;
  card_.unmount();
  let resumed = 0;
  let quiet = true;
  // Each says all that takes an app over or gives it away, at every turn.
  const views = [0, 1, 2].map(() => {
    let send = (_: string) => {};
    attach(key, (_, say) => {
      send = say;
      return {
        seen: () => true,
        resume() {
          resumed++;
          if (quiet) return;
          for (const line of ["hide", "focus", "show", "key 30 1 0"]) say(line);
        },
        letGo() {
          if (!quiet) send("focus");
        },
        density: () => 1,
        destroy() {},
      } as never;
    });
    return (line: string) => send(line);
  });
  quiet = false;
  resumed = 0;
  for (const say of views) say("key 30 1 0");
  expect(resumed).toBeGreaterThan(0);
  expect(resumed).toBeLessThanOrEqual(6);
});

it("scrolls at once wherever it is shown, though the app says it can only once", async () => {
  /** What the app hears of a turn, with the pointer where it was. */
  const turn = async () => {
    await wait(20);
    const from = told().length;
    screen
      .getAllByRole("textbox", { hidden: true })
      .at(-1)
      ?.previousElementSibling?.dispatchEvent(
        new WheelEvent("wheel", { deltaY: 40, bubbles: true }),
      );
    await wait(20);
    return told()
      .slice(from)
      .map((line) => line.split(" ")[0])
      .filter((word) => word === "move" || word === "wheel");
  };
  events = [{ id: "m", kind: 9, pubkey: "p" }];
  await card(CODE, null, "m");
  await runIt();
  expect(await turn()).toEqual([]);
  say?.({ kind: "reach", sides: 2 });
  expect(await turn()).toEqual(["move", "wheel"]);
  const { Large } = await import("./Large");
  render(<Large />);
  await userEvent.click(button("Open large"));
  expect(await turn()).toEqual(["move", "wheel"]);
  await userEvent.keyboard("{Escape}");
  expect(await turn()).toEqual(["move", "wheel"]);
  // Back from a window, where it scrolled to its end.
  say?.({ kind: "away" });
  say?.({ kind: "here", w: 640, h: 300, height: 300, sides: 1 });
  expect(await turn()).toEqual([]);
  // The other way from there, on a copy of it that comes later.
  say?.({ kind: "reach", sides: 2 });
  await card(CODE, null, "m");
  expect(await turn()).toEqual(["move", "wheel"]);
});

it("gives the keyboard's place back when the code closes", async () => {
  await card();
  const { Large } = await import("./Large");
  render(<Large />);
  const close = async () => {
    await vi.waitFor(() => expect(screen.getByRole("dialog")).toHaveFocus());
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    await vi.waitFor(() => expect(button("More")).toHaveFocus());
  };
  // On the cover, and at the running app.
  await choose("View code");
  await close();
  await runIt();
  button("More").focus();
  await userEvent.keyboard("{Enter}");
  const item = await screen.findByRole("menuitem", { name: "View code" });
  while (document.activeElement !== item)
    await userEvent.keyboard("{ArrowDown}");
  await userEvent.keyboard("{Enter}");
  await close();
  expect(screen.queryByRole("menu")).toBeNull();
});

it("keeps the message's picture only until the app is back in it", async () => {
  await openLarge();
  const {
    closeLarge,
    openLarge: again,
    openWindow,
    snapshot,
    stillOf,
  } = await import("./runner");
  const key = snapshot().running[0]?.key ?? 0;
  const who = { from: "Scout", picture: null };
  const context = {
    putImageData() {},
  } as unknown as CanvasRenderingContext2D;
  const draws = vi
    .spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockReturnValue(context);
  onTestFinished(() => void draws.mockReturnValue(null));
  const frame = () =>
    say?.({ kind: "frame", w: 640, h: 300, x: 0, y: 0, dw: 640, dh: 300 });
  act(() => closeLarge(key));
  frame();
  expect(stillOf(key)).toBeUndefined();
  act(() => again(key, who));
  const still = stillOf(key);
  expect(still).toBeDefined();
  // Drawn large meanwhile, which is no picture for the message.
  say?.({ kind: "frame", w: 900, h: 700, x: 0, y: 0, dw: 900, dh: 700 });
  // Until its first picture back there.
  act(() => closeLarge(key));
  expect(stillOf(key)).toBe(still);
  frame();
  expect(stillOf(key)).toBeUndefined();
  // Back, and large again before it was drawn: that is still needed.
  act(() => again(key, who));
  say?.({ kind: "frame", w: 900, h: 700, x: 0, y: 0, dw: 900, dh: 700 });
  act(() => closeLarge(key));
  act(() => again(key, who));
  await wait(1300);
  expect(stillOf(key)).toBeDefined();
  // So it is on the way from there to a window.
  act(() => closeLarge(key));
  await act(() => openWindow(key, who));
  await wait(1300);
  expect(stillOf(key)).toBeDefined();
  say?.({ kind: "away" });
  // It draws nothing after it is back.
  say?.({ kind: "here", w: 640, h: 300, height: 300, sides: 0 });
  await wait(1300);
  expect(stillOf(key)).toBeUndefined();
  // A window that can't open leaves the app where it is.
  const { invoke: native } = await import("@tauri-apps/api/core");
  const does = vi.mocked(native).getMockImplementation();
  let refuse = (_: string) => {};
  vi.mocked(native).mockImplementation(async (command, args) =>
    command === "mini_app_float"
      ? new Promise((_, reject) => {
          refuse = reject;
        })
      : does?.(command, args),
  );
  const opens = openWindow(key, who);
  expect(stillOf(key)).toBeDefined();
  // A second click is refused, and the first window still comes.
  const first = refuse;
  const second = openWindow(key, who);
  refuse("This mini app isn't in its message");
  await second;
  expect(stillOf(key)).toBeDefined();
  first("no window");
  await opens;
  expect(stillOf(key)).toBeUndefined();
});

it("keeps its message's height when it goes from large to a window", async () => {
  await openLarge();
  say?.({ kind: "height", height: 900 });
  await userEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", { name: "More" }),
  );
  await userEvent.click(
    await screen.findByRole("menuitem", { name: "Open in separate window" }),
  );
  say?.({ kind: "away" });
  await wait(900);
  const { snapshot } = await import("./runner");
  expect(snapshot().running[0]).toMatchObject({ away: true, height: 300 });
});

it("follows Buzz's look while it is large and its message has left the list", async () => {
  events = [{ id: "m", kind: 9, pubkey: "p" }];
  const list = await card(CODE, null, "m");
  await runIt();
  const { Large } = await import("./Large");
  render(<Large />);
  await userEvent.click(button("Open large"));
  list.unmount();
  onTestFinished(() => {
    delete document.documentElement.dataset.colorMode;
  });
  document.documentElement.dataset.colorMode = "dark";
  await vi.waitFor(() =>
    expect(invoke).toHaveBeenCalledWith(
      "mini_app_look",
      expect.objectContaining({ dark: true }),
    ),
  );
});

it("keeps a page's own height within bounds", async () => {
  const view = await card();
  await runIt();
  const { snapshot } = await import("./runner");
  for (const [asked, given] of [
    [99999, 640],
    [1, 160],
  ]) {
    say?.({ kind: "height", height: asked });
    await vi.waitFor(() => expect(snapshot().running[0]?.height).toBe(given));
  }
  view.unmount();
});

it("slows an app down that keeps changing its height", async () => {
  const view = await card();
  await runIt();
  const { snapshot } = await import("./runner");
  const seen = new Set<number>();
  const now = vi.spyOn(performance, "now");
  onTestFinished(() => {
    vi.useRealTimers();
    now.mockRestore();
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let at = performance.now();
  now.mockImplementation(() => at);
  for (let i = 0; i < 200; i++) {
    at += 100;
    vi.advanceTimersByTime(100);
    say?.({ kind: "height", height: 200 + i });
    seen.add(snapshot().running[0]?.height ?? 0);
  }
  // In 20 seconds. Without the brake it is 60 or more.
  expect(seen.size).toBeLessThan(15);
  // After a rest it is quick again.
  for (const rest of [10000, 20000]) {
    at += rest;
    vi.advanceTimersByTime(rest);
  }
  say?.({ kind: "height", height: 500 });
  expect(snapshot().running[0]?.height).toBe(500);
  view.unmount();
});

it("ends when its message is deleted or can no longer be read", async () => {
  for (const after of [
    [{ id: "d", kind: 5, pubkey: "p", tags: [["e", "m"]] }],
    [],
  ]) {
    vi.resetModules();
    events = [{ id: "m", kind: 9, pubkey: "p" }];
    const view = await card(CODE, null, "m");
    await runIt();
    events = after;
    act(changed);
    expect(invoke).toHaveBeenCalledWith("mini_app_stop", { id: next });
    expect(button("Run")).toBeVisible();
    view.unmount();
  }
});

it("ends when an edit the list shows takes its code away", async () => {
  const [channel, m] = [
    ["h", "c"],
    ["e", "m"],
  ];
  const message = {
    id: "m",
    kind: 9,
    pubkey: "p",
    content: CODE,
    tags: [channel],
    created_at: 0,
  };
  const edit = (pubkey: string, content: string, created_at: number) => ({
    id: `e${created_at}`,
    kind: 40003,
    pubkey,
    content,
    created_at,
    tags: [channel, m],
  });
  const withdrawn = {
    id: "w",
    kind: 5,
    pubkey: "p",
    content: "",
    created_at: 9,
    tags: [["e", "e3"]],
  };
  events = [message];
  await card(CODE, null, "m");
  await runIt();
  const still = [
    [edit("p", `New words\n> ${CODE}`, 1)],
    [edit("stranger", "Not theirs to change", 2)],
    [edit("p", "Another app", 3), withdrawn],
  ];
  for (const more of still) {
    events = [message, ...more];
    act(changed);
    expect(button("Stop")).toBeVisible();
  }
  // Not before it is known that nobody withdrew it.
  answered = false;
  events = [message, edit("owner", "Another app", 4), edit("p", CODE, 1)];
  act(changed);
  expect(button("Stop")).toBeVisible();
  answered = true;
  act(changed);
  expect(button("Run")).toBeVisible();
});

it("keeps running while its message is scrolled away", async () => {
  events = [{ id: "m", kind: 9, pubkey: "p" }];
  const view = await card(CODE, null, "m");
  await runIt();
  view.unmount();
  expect(invoke).not.toHaveBeenCalledWith("mini_app_stop", expect.anything());
});

/** The views the runner has, each as the reader sees it. */
async function views() {
  const { attach, snapshot } = await import("./runner");
  const key = snapshot().running[0]?.key ?? 0;
  const said: string[] = [];
  vi.mocked(invoke).mockImplementation(async (_, args) => {
    const { id, lines = [] } = args as { id?: number; lines?: string[] };
    // An app of the test before may still be going out of sight.
    if (id === next) said.push(...lines);
  });
  const view = (name: string, seen: boolean) => {
    const own = {
      seen,
      say: (_: string) => {},
      copied: 0,
      release: () => {},
    };
    own.release = attach(key, (_, send) => {
      own.say = send;
      return {
        seen: () => own.seen,
        resume: () => send(own.seen ? "show" : "hide"),
        copy: () => own.copied++,
        hear: () => send(name),
        letGo() {},
        density: () => 1,
        destroy() {},
      } as never;
    });
    return own;
  };
  const front = async () => {
    said.length = 0;
    say?.({ kind: "frame", w: 64, h: 30, x: 0, y: 0, dw: 64, dh: 30 });
    await vi.waitFor(() => expect(said).not.toHaveLength(0));
    return said.at(-1);
  };
  return { view, front, said };
}

it("keeps showing where the reader is when a copy is out of sight", async () => {
  events = [{ id: "m", kind: 9, pubkey: "p" }];
  const card_ = await card(CODE, null, "m");
  await runIt();
  const { view, front, said } = await views();
  const a = view("a", true);
  card_.unmount();
  expect(await front()).toBe("a");
  // The list draws the row again, out of sight, and that says so.
  const b = view("b", false);
  b.say("hide");
  expect(await front()).toBe("a");
  expect(said).not.toContain("hide");
  // The reader scrolls to that one, away from the first.
  a.seen = false;
  b.seen = true;
  b.say("show");
  expect(await front()).toBe("b");
  // In sight twice, as in a thread: both have the picture, and the one that is
  // used gets the hands.
  a.seen = true;
  await front();
  expect(a.copied).toBeGreaterThan(0);
  a.say("move 1 1");
  expect(await front()).toBe("a");
  a.release();
  expect(await front()).toBe("b");
  // The last one going out of sight does stop the drawing.
  b.seen = false;
  b.say("hide");
  await vi.waitFor(() => expect(said).toContain("hide"));
});

it("runs in its own message, not in another with the same code", async () => {
  events = [
    { id: "m", kind: 9, pubkey: "p" },
    { id: "n", kind: 9, pubkey: "p" },
  ];
  const first = await card(CODE, null, "m");
  await runIt();
  first.unmount();
  const second = await card(CODE, null, "n");
  expect(button("Run")).toBeVisible();
  second.unmount();
  await card(CODE, null, "m");
  expect(button("Stop")).toBeVisible();
});

it("ends with its card outside a message", async () => {
  const view = await card();
  await runIt();
  view.unmount();
  expect(invoke).toHaveBeenCalledWith("mini_app_stop", { id: next });
});

it("stops an app that is still starting", async () => {
  await card();
  let hear = (_: object) => {};
  let fail = (_: string) => {};
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command !== "mini_app_run") return undefined;
    const { onEvent } = args as { onEvent: { onmessage(event: object): void } };
    hear = onEvent.onmessage;
    return new Promise((_, reject) => {
      fail = reject;
    });
  });
  await userEvent.click(button("Run"));
  await userEvent.click(button("Stop"));
  // Before it has a number, and as soon as it does.
  expect(invoke).not.toHaveBeenCalledWith("mini_app_stop", expect.anything());
  act(() => hear({ kind: "made", id: 77 }));
  expect(invoke).toHaveBeenLastCalledWith("mini_app_stop", { id: 77 });
  await act(async () => fail("stopped"));
  expect(button("Run")).toBeVisible();
  expect(screen.queryByText("It couldn't start.")).toBeNull();
});

it("takes Run away when a start finds the box no longer seals", async () => {
  await card();
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "mini_app_run") throw "can't seal a mini app";
    return "sealing";
  });
  await userEvent.click(button("Run"));
  expect(screen.queryByRole("button", { name: "Run" })).toBeNull();
  expect(screen.getByText(/can’t run mini apps safely/)).toBeVisible();
});

it("says so in a line where nothing can seal it, or it is too large", async () => {
  const large = "é".repeat(33 * 1024);
  for (const [code, refusal] of [
    [CODE, "system"],
    [CODE, "sealing"],
    [large, null],
  ] as const) {
    vi.resetModules();
    const view = await card(code, refusal);
    const { Large } = await import("./Large");
    const over = render(<Large />);
    expect(screen.queryByRole("button", { name: "Run" })).toBeNull();
    expect(screen.queryByText(code)).toBeNull();
    await choose("View code");
    expect(screen.getByText(code)).toBeVisible();
    over.unmount();
    view.unmount();
  }
});

it("shows a title as plain words, whatever is in it", async () => {
  await card("<title>Safe\u202e\u0007 <b>\n</title><title>gub\u202e x</title>");
  expect(screen.getByText("gub x")).toBeVisible();
});
