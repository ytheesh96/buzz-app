// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { isTauri } from "@tauri-apps/api/core";
import { createPortal } from "react-dom";
import { afterEach, expect, it, vi } from "vitest";
import { ComposerSheet } from "./ComposerSheet";

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  isTauri: vi.fn(() => false),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("leaves Escape to a modal opened over it", () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const pane = document.body.appendChild(document.createElement("div"));
  const dock = pane.appendChild(document.createElement("div"));
  const composer = pane.appendChild(document.createElement("div"));
  const onOpenChange = vi.fn();
  const heard = vi.fn();
  const listen = (event: KeyboardEvent) => heard(event.key);
  document.addEventListener("keydown", listen);
  // Media opened from the sheet renders in its tree, portalled to the body.
  render(
    <ComposerSheet
      open
      onOpenChange={onOpenChange}
      host={{ dock, composer }}
      title="Thread"
    >
      {createPortal(
        <section role="dialog" aria-modal="true" aria-label="Image viewer" />,
        document.body,
      )}
    </ComposerSheet>,
  );
  fireEvent.keyDown(screen.getByRole("dialog", { name: "Image viewer" }), {
    key: "Escape",
  });
  expect(heard).toHaveBeenCalledWith("Escape");
  expect(onOpenChange).not.toHaveBeenCalled();
  document.removeEventListener("keydown", listen);
  pane.remove();
});

// WebKitGTK keeps window-sized textures for each size a sheet has as it opens.
it.each([
  { native: true, platform: "Linux x86_64", grows: false },
  { native: true, platform: "MacIntel", grows: true },
  { native: false, platform: "Linux x86_64", grows: true },
])(
  "opens at one size only in the Linux desktop app ($platform, native $native)",
  ({ native, platform, grows }) => {
    vi.mocked(isTauri).mockReturnValue(native);
    vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    const computed = window.getComputedStyle;
    // jsdom leaves out clip-path, which the sheet reads as a running close.
    vi.spyOn(window, "getComputedStyle").mockImplementation((...args) =>
      Object.assign(computed(...args), { clipPath: "none" }),
    );
    const sizes = new Set<unknown>();
    Element.prototype.animate = function (keyframes) {
      if (this.matches("[data-details-sheet-surface]"))
        for (const { transform } of keyframes as Keyframe[])
          sizes.add(transform);
      return { cancel() {}, finished: Promise.resolve() } as never;
    };
    const pane = document.body.appendChild(document.createElement("div"));
    const dock = pane.appendChild(document.createElement("div"));
    const composer = pane.appendChild(document.createElement("div"));
    render(
      <ComposerSheet
        open
        onOpenChange={() => {}}
        host={{ dock, composer }}
        title="Thread"
      >
        Replies
      </ComposerSheet>,
    );
    expect(sizes.size).toBe(grows ? 2 : 1);
    Reflect.deleteProperty(Element.prototype, "animate");
    pane.remove();
  },
);
