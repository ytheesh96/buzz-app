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
let end: ((reason: string) => void) | undefined;
let next = 0;
/** What the session shows of the message, and how it says that changed. */
let events: { id: string; kind: number }[] = [];
let changed = () => {};
const session = {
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

async function card(code = CODE, available = true, messageId?: string) {
  vi.mocked(isTauri).mockReturnValue(true);
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "mini_app_available") return available;
    if (command === "mini_app_run") {
      const channel = (args as { onEnd: { onmessage(reason: string): void } })
        .onEnd;
      end = (reason) => channel.onmessage(reason);
      return ++next;
    }
    end?.("stopped");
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

beforeEach(() => vi.resetModules());
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it("runs nothing until Run, then stops on Stop", async () => {
  await card();
  expect(screen.getByText("Dilution")).toBeVisible();
  expect(runs()).toHaveLength(0);
  await userEvent.click(screen.getByRole("button", { name: "Run" }));
  expect(runs()).toHaveLength(1);
  expect(runs()[0]?.[1]).toHaveProperty("html", expect.stringContaining(CODE));
  await userEvent.click(screen.getByRole("button", { name: "Stop" }));
  expect(invoke).toHaveBeenCalledWith("mini_app_stop", { id: next });
  expect(screen.getByRole("button", { name: "Run" })).toBeVisible();
});

it("says why an app ended by itself and offers Run again", async () => {
  await card();
  await userEvent.click(screen.getByRole("button", { name: "Run" }));
  act(() => end?.("memory"));
  expect(screen.getByRole("status")).toHaveTextContent("too much memory");
  expect(screen.getByRole("button", { name: "Run" })).toBeVisible();
});

it("ends when its message is deleted or can no longer be read", async () => {
  for (const after of [[{ id: "d", kind: 5 }], []]) {
    vi.resetModules();
    events = [{ id: "m", kind: 9 }];
    const view = await card(CODE, true, "m");
    await userEvent.click(screen.getByRole("button", { name: "Run" }));
    expect(screen.getByRole("button", { name: "Stop" })).toBeVisible();
    events = after;
    act(changed);
    expect(invoke).toHaveBeenLastCalledWith("mini_app_stop", { id: next });
    view.unmount();
  }
});

it("keeps running while its message is scrolled away", async () => {
  events = [{ id: "m", kind: 9 }];
  const view = await card(CODE, true, "m");
  await userEvent.click(screen.getByRole("button", { name: "Run" }));
  view.unmount();
  expect(invoke).not.toHaveBeenCalledWith("mini_app_stop", expect.anything());
});

it("ends with its card outside a message", async () => {
  const view = await card();
  await userEvent.click(screen.getByRole("button", { name: "Run" }));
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
  await userEvent.click(screen.getByRole("button", { name: "Run" }));
  await userEvent.click(screen.getByRole("button", { name: "Stop" }));
  expect(invoke).toHaveBeenLastCalledWith("mini_app_stop", { id: null });
  // It may have started before that arrived.
  await act(async () => started(77));
  expect(invoke).toHaveBeenLastCalledWith("mini_app_stop", { id: 77 });
});

it("takes Run away when a start finds the box no longer seals", async () => {
  await card();
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "mini_app_run") throw "can't seal a mini app";
    return false;
  });
  await userEvent.click(screen.getByRole("button", { name: "Run" }));
  expect(screen.queryByRole("button", { name: "Run" })).toBeNull();
  expect(screen.getByText(CODE)).toBeVisible();
});

it("shows the code without Run where nothing can seal it", async () => {
  await card(CODE, false);
  expect(screen.queryByRole("button", { name: "Run" })).toBeNull();
  expect(screen.getByText(CODE)).toBeVisible();
});

it("doesn't run a page over the message limit", async () => {
  await card("é".repeat(33 * 1024));
  expect(screen.queryByRole("button", { name: "Run" })).toBeNull();
});
