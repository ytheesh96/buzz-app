// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  invoke: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => tauri);

import { CommunityConnectionStatus } from "./CommunityConnectionStatus";
import {
  communityLink,
  communityLinkLabel,
  deviceNodeId,
} from "./connection-path";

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

/** relay_connection_path reads (the device id is read once, separately). */
const pathCalls = () =>
  tauri.invoke.mock.calls.filter(
    ([command]) => command === "relay_connection_path",
  ).length;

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
  [
    { routed: true, last: "dns", waitingApproval: true },
    "waiting-public",
    "Private link: waiting for the community's owner to approve this device (using public internet meanwhile)",
  ],
  [
    { routed: true, last: null, waitingApproval: true },
    "waiting",
    "Private link: waiting for the community's owner to approve this device. It can't connect until they do.",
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
  expect(pathCalls()).toBe(1);
  unmount();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(15000);
  expect(pathCalls()).toBe(1);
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
  expect(pathCalls()).toBe(1);

  act(() => setVisibility("hidden"));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15000);
  });
  expect(pathCalls()).toBe(1);

  // Back in view, the overdue read runs at once.
  tauri.invoke.mockResolvedValue({ routed: true, last: "dns" });
  await act(async () => setVisibility("visible"));
  expect(pathCalls()).toBe(2);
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

const DEVICE = `ab12cd34ef56${"5".repeat(52)}`;

it("shows this device's code with a private link, and asks to send it while waiting", async () => {
  let path: unknown = { routed: true, last: "dns", waitingApproval: true };
  tauri.invoke.mockImplementation(async (command: string) =>
    command === "relay_iroh_device_id" ? DEVICE : path,
  );
  vi.useFakeTimers();
  render(<CommunityConnectionStatus address={COMMUNITY} />);
  await act(async () => {});
  expect(screen.getByTestId("community-connection-status").dataset.link).toBe(
    "waiting-public",
  );
  expect(screen.getByTestId("community-device-code").textContent).toBe(
    "This device: ab12-cd34-ef56. Send this code to the owner so they can approve it.",
  );
  // A guest is told what the link's owner sees, as the owner is.
  expect(screen.getByTestId("community-device-note").textContent).toMatch(
    /type and system .* not its name/,
  );

  // Approved: the private link is in use; the code stays for reference.
  path = { routed: true, last: "iroh", waitingApproval: false };
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
  });
  expect(lineText()).toBe("Connection: Private link");
  expect(screen.getByTestId("community-device-code").textContent).toBe(
    "This device: ab12-cd34-ef56",
  );

  // No route: no code.
  path = { routed: false, last: null, waitingApproval: false };
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
  });
  expect(screen.queryByTestId("community-device-code")).toBeNull();
  expect(screen.queryByTestId("community-device-note")).toBeNull();
});

it("reads the device id only when it is one", async () => {
  tauri.invoke.mockResolvedValue("not-an-id");
  expect(await deviceNodeId()).toBeUndefined();
  tauri.invoke.mockResolvedValue(DEVICE);
  expect(await deviceNodeId()).toBe(DEVICE);
  expect(tauri.invoke).toHaveBeenLastCalledWith("relay_iroh_device_id");
  tauri.isTauri.mockReturnValue(false);
  expect(await deviceNodeId()).toBeUndefined();
});
