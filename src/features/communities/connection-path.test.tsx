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
});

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

it("is always the public internet outside the desktop app", async () => {
  tauri.isTauri.mockReturnValue(false);
  expect(await communityLink(COMMUNITY)).toBe("public");
  expect(tauri.invoke).not.toHaveBeenCalled();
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
