// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  invoke: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => tauri);

import { CommunityConnectionStatus } from "./CommunityConnectionStatus";
import { communityLink, communityLinkLabel } from "./connection-path";

const COMMUNITY = "wss://relay.example.org";

beforeEach(() => {
  tauri.isTauri.mockReturnValue(true);
  tauri.invoke.mockReset();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  setVisibility("visible");
});

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => state,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

const lineText = () =>
  screen.queryByTestId("community-connection-status")?.textContent;

it.each([
  [{ routed: false, last: null }, "public", "Connection: Public internet"],
  [{ routed: true, last: "iroh" }, "private", "Connection: Private link"],
  [
    { routed: true, last: "dns" },
    "fallback",
    "Private link saved, not in use (using public internet)",
  ],
  [
    { routed: true, last: null },
    "saved",
    "Private link saved, not connected yet",
  ],
])("reads %j as %s", async (path, link, label) => {
  tauri.invoke.mockResolvedValue(path);
  const read = await communityLink(COMMUNITY);
  expect(read).toBe(link);
  expect(communityLinkLabel(read as never)).toBe(label);
  expect(tauri.invoke).toHaveBeenCalledWith("relay_connection_path", {
    community: COMMUNITY,
  });
});

it("says nothing when native code can't tell", async () => {
  tauri.invoke.mockRejectedValue(new Error("Invalid community URL."));
  expect(await communityLink(COMMUNITY)).toBeUndefined();
});

it("says nothing outside the desktop app", async () => {
  tauri.isTauri.mockReturnValue(false);
  expect(await communityLink(COMMUNITY)).toBeUndefined();
  expect(tauri.invoke).not.toHaveBeenCalled();
});

it("stops polling on unmount", async () => {
  vi.useFakeTimers();
  tauri.invoke.mockResolvedValue({ routed: true, last: "iroh" });
  const { unmount } = render(<CommunityConnectionStatus address={COMMUNITY} />);
  await act(async () => {});
  expect(tauri.invoke).toHaveBeenCalledTimes(1);
  unmount();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(15000);
  expect(tauri.invoke).toHaveBeenCalledTimes(1);
});

it("resets the line when the address changes", async () => {
  vi.useFakeTimers();
  tauri.invoke.mockResolvedValue({ routed: true, last: "iroh" });
  const { rerender } = render(
    <CommunityConnectionStatus address={COMMUNITY} />,
  );
  await act(async () => {});
  expect(lineText()).toBe("Connection: Private link");

  // The other community's answer hasn't come back: nothing, not the old line.
  let answer: (path: unknown) => void = () => {};
  tauri.invoke.mockReturnValue(new Promise((resolve) => (answer = resolve)));
  rerender(<CommunityConnectionStatus address="wss://other.example.org" />);
  await act(async () => {});
  expect(lineText()).toBeUndefined();
  expect(tauri.invoke).toHaveBeenLastCalledWith("relay_connection_path", {
    community: "wss://other.example.org",
  });

  await act(async () => answer({ routed: false, last: null }));
  expect(lineText()).toBe("Connection: Public internet");
});

it("pauses polling while the window is hidden", async () => {
  vi.useFakeTimers();
  tauri.invoke.mockResolvedValue({ routed: true, last: "iroh" });
  render(<CommunityConnectionStatus address={COMMUNITY} />);
  await act(async () => {});
  expect(tauri.invoke).toHaveBeenCalledTimes(1);

  act(() => setVisibility("hidden"));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15000);
  });
  expect(tauri.invoke).toHaveBeenCalledTimes(1);

  // Back in view, the overdue read runs at once.
  tauri.invoke.mockResolvedValue({ routed: true, last: "dns" });
  await act(async () => setVisibility("visible"));
  expect(tauri.invoke).toHaveBeenCalledTimes(2);
  expect(lineText()).toBe(
    "Private link saved, not in use (using public internet)",
  );
});

it("shows the path in use and follows a fallback", async () => {
  vi.useFakeTimers();
  tauri.invoke.mockResolvedValue({ routed: true, last: "iroh" });
  render(<CommunityConnectionStatus address={COMMUNITY} />);
  await act(async () => {});
  const line = screen.getByTestId("community-connection-status");
  expect(line.textContent).toBe("Connection: Private link");

  tauri.invoke.mockResolvedValue({ routed: true, last: "dns" });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
  });
  expect(screen.getByTestId("community-connection-status").textContent).toBe(
    "Private link saved, not in use (using public internet)",
  );
});

it("renders nothing until it knows", async () => {
  tauri.invoke.mockRejectedValue(new Error("no"));
  render(<CommunityConnectionStatus address={COMMUNITY} />);
  await act(async () => {});
  expect(screen.queryByTestId("community-connection-status")).toBeNull();
});
