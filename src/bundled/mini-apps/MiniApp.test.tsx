// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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

async function card(code = CODE, available = true) {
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
  render(<MiniApp code={code} />);
  await act(async () => {});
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

it("shows the code without Run where nothing can seal it", async () => {
  await card(CODE, false);
  expect(screen.queryByRole("button", { name: "Run" })).toBeNull();
  expect(screen.getByText(CODE)).toBeVisible();
});

it("doesn't run a page over the message limit", async () => {
  await card("é".repeat(33 * 1024));
  expect(screen.queryByRole("button", { name: "Run" })).toBeNull();
});
