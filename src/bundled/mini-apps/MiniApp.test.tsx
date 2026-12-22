// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { RelayData } from "../../features/relay/service";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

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
/** What the session shows of the message, and how it says that changed. */
let events: { id: string; kind: number; pubkey: string; content?: string }[] =
  [];
let changed = () => {};
const session = {
  profiles: { snapshot: () => new Map([["p", { name: "Scout" }]]) },
  names: { resolve: (_: string, name: string) => name },
  media: () => undefined,
  observe: () => ({
    snapshot: () => ({ events }),
    subscribe(listener: () => void) {
      changed = listener;
      return () => {};
    },
    refresh: async () => {},
    dispose() {},
  }),
};
const relay = {
  snapshot: () => ({ session }),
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
  await userEvent.click(button("Open in a window"));
  expect(invoke).toHaveBeenCalledWith("mini_app_float", {
    id: next,
    view: expect.objectContaining({ title: "Dilution", from: "Scout" }),
  });
  say?.({ kind: "away" });
  await userEvent.click(button("Bring back"));
  expect(invoke).toHaveBeenCalledWith("mini_app_put_back", { id: next });
  say?.({ kind: "here", w: 640, h: 300, height: 300 });
  expect(button("Stop")).toBeVisible();
  expect(runs()).toHaveLength(1);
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
    await vi.waitFor(() => expect(snapshot().running?.height).toBe(given));
  }
  view.unmount();
});

it("ends when its message is deleted or can no longer be read", async () => {
  for (const after of [[{ id: "d", kind: 5, pubkey: "p" }], []]) {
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

it("ends when an edit takes its code away, not when it stays", async () => {
  const message = { id: "m", kind: 9, pubkey: "p" };
  const edit = (content: string, created_at: number) => ({
    id: `e${created_at}`,
    kind: 40003,
    pubkey: "p",
    content,
    created_at,
  });
  events = [message];
  await card(CODE, null, "m");
  await runIt();
  events = [message, edit(`New words\n> ${CODE}`, 1)];
  act(changed);
  expect(button("Stop")).toBeVisible();
  events = [message, edit("Another app", 2), edit(CODE, 1)];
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

it("stays in sight when the list draws its row again", async () => {
  events = [{ id: "m", kind: 9, pubkey: "p" }];
  await card(CODE, null, "m");
  await runIt();
  const { attach } = await import("./runner");
  const said: string[] = [];
  const view = (send: (line: string) => void) =>
    ({
      resume: () => send("show"),
      hear() {},
      destroy: () => send("blur"),
    }) as never;
  vi.mocked(invoke).mockImplementation(async (_, args) => {
    said.push(...((args as { lines?: string[] }).lines ?? []));
  });
  // Whichever goes first, the app stays with one that is still there.
  const all = [attach(view), attach(view), attach(view)];
  all[0]?.();
  await vi.waitFor(() => expect(said).toEqual(["show", "show", "show"]));
  all[2]?.();
  await vi.waitFor(() => expect(said.slice(3)).toEqual(["blur", "show"]));
  all[1]?.();
  // The card itself is the last one left.
  await vi.waitFor(() => expect(said.slice(5)).toEqual(["blur", "show", "go"]));
});

it("ends with its card outside a message", async () => {
  const view = await card();
  await runIt();
  view.unmount();
  expect(invoke).toHaveBeenCalledWith("mini_app_stop", { id: next });
});

it("stops an app that is still starting", async () => {
  await card();
  let started = (_: number) => {};
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "mini_app_run")
      return new Promise((resolve) => {
        started = resolve;
      });
    return undefined;
  });
  await userEvent.click(button("Run"));
  await userEvent.click(button("Stop"));
  expect(invoke).toHaveBeenLastCalledWith("mini_app_stop", { id: null });
  // It may have started before that arrived.
  await act(async () => started(77));
  expect(invoke).toHaveBeenCalledWith("mini_app_stop", { id: 77 });
});

it("takes Run away when a start finds the box no longer seals", async () => {
  await card();
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "mini_app_run") throw "can't seal a mini app";
    return "sealing";
  });
  await userEvent.click(button("Run"));
  expect(screen.queryByRole("button", { name: "Run" })).toBeNull();
  expect(screen.getByText(CODE)).toBeVisible();
});

it("shows only the code where nothing can seal it, or it is too large", async () => {
  const large = "é".repeat(33 * 1024);
  for (const [code, refusal] of [
    [CODE, "system"],
    [CODE, "sealing"],
    [large, null],
  ] as const) {
    vi.resetModules();
    const view = await card(code, refusal);
    expect(screen.queryByRole("button", { name: "Run" })).toBeNull();
    expect(screen.getByText(code)).toBeVisible();
    view.unmount();
  }
});

it("shows a title as plain words, whatever is in it", async () => {
  await card("<title>Safe\u202e\u0007 <b>\n</title><title>gub\u202e x</title>");
  expect(screen.getByText("gub x")).toBeVisible();
});
