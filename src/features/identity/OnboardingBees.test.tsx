// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { isTauri } from "@tauri-apps/api/core";
import { afterEach, expect, it, vi } from "vitest";
import { OnboardingBees } from "./OnboardingBees";

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  isTauri: vi.fn(() => false),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("animates only a visible area and resumes when a zero-size surface gains dimensions", () => {
  let width = 0;
  let height = 0;
  let resized = () => {};
  const frame = vi.fn(() => 1);
  const cancel = vi.fn();
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(
    () => width,
  );
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(
    () => height,
  );
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  vi.stubGlobal("requestAnimationFrame", frame);
  vi.stubGlobal("cancelAnimationFrame", cancel);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resized = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  render(<OnboardingBees />);
  expect(frame).not.toHaveBeenCalled();
  width = 800;
  height = 600;
  act(resized);
  expect(frame).toHaveBeenCalledOnce();
  width = 0;
  act(resized);
  expect(cancel).toHaveBeenLastCalledWith(1);
  expect(frame).toHaveBeenCalledOnce();
  width = 800;
  act(resized);
  expect(frame).toHaveBeenCalledTimes(2);
});

// WebKitGTK otherwise keeps window-wide textures for every frame the bees move.
it.each([
  { native: true, platform: "Linux x86_64", layered: true },
  { native: true, platform: "MacIntel", layered: false },
  { native: false, platform: "Linux x86_64", layered: false },
])(
  "gives each bee its own layer only in the Linux desktop app ($platform, native $native)",
  ({ native, platform, layered }) => {
    vi.mocked(isTauri).mockReturnValue(native);
    vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    const { container } = render(<OnboardingBees />);
    const bees = [...(container.firstElementChild?.children ?? [])];
    expect(bees.length).toBeGreaterThan(0);
    for (const bee of bees)
      expect((bee as HTMLElement).style.willChange === "transform").toBe(
        layered,
      );
  },
);
