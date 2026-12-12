// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { RelayData } from "../../features/relay/service";
import { MachinesPage } from "./MachinesPage";

const DETAILS_WIDTH = 304;
const connection = { status: "ready", session: {}, viewer: "ab".repeat(32) };
const relay = {
  subscribe: () => () => {},
  snapshot: () => connection,
} as unknown as RelayData;
const details = () => screen.queryByRole("complementary");
const thisComputer = () =>
  screen.queryByRole("button", { name: /^This computer/ });

/** Renders the page `width` px wide and settles its layout, the way a browser
 * does: lay out, tell the ResizeObservers, and again if that moved anything.
 * Returns what each pass showed. */
function settle(width: number) {
  const callbacks = new Set<() => void>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private callback: () => void) {}
      observe() {
        callbacks.add(this.callback);
      }
      unobserve() {}
      disconnect() {
        callbacks.delete(this.callback);
      }
    },
  );
  // jsdom has no layout: the details take their width out of the area beside
  // them, and everything else is as wide as the page.
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(
    function (this: HTMLElement) {
      const beside = this.parentElement?.querySelector(":scope > aside");
      return beside && beside !== this ? width - DETAILS_WIDTH : width;
    },
  );
  render(<MachinesPage relay={relay} navigator={{ open: vi.fn() }} />);
  return Array.from({ length: 6 }, () => {
    act(() => {
      for (const callback of [...callbacks]) callback();
    });
    return details() !== null;
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// At 989px the map fits, but not beside the details: showing them used to hide
// them again, over and over, for as long as the page was open.
it.each([
  [749, false],
  [989, false],
  [1054, true],
])("settles on one layout in a page %ipx wide", (width, beside) => {
  expect(settle(width)).toEqual(Array(6).fill(beside));
});

it("opens the details in place of a map they don't fit beside", () => {
  settle(989);
  fireEvent.click(thisComputer() as HTMLElement);
  expect(details()).not.toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "All machines" }));
  expect(details()).toBeNull();
  expect(thisComputer()).not.toBeNull();
});
