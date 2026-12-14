import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  invoke: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => tauri);
const toast = vi.hoisted(() => ({ showHostToast: vi.fn() }));
vi.mock("../../shared/design-system/ui/Toast", () => toast);

import { IrohRouteConfirm } from "./IrohRouteConfirm";
import {
  irohRouteChanges,
  offerInviteIrohRoute,
  resetOfferedIrohRoutes,
  saveOfferedIrohRoutes,
} from "./invite-iroh-route";

// A placeholder gateway address (base64url JSON EndpointAddr).
const ADDR = btoa(
  JSON.stringify({
    id: "ab".repeat(32),
    addrs: [{ Relay: "https://iroh-relay.example./" }],
  }),
)
  .replace(/\+/g, "-")
  .replace(/\//g, "_")
  .replace(/=+$/, "");

beforeEach(() => {
  resetOfferedIrohRoutes();
  tauri.invoke.mockReset();
  toast.showHostToast.mockReset();
});
afterEach(() => {
  cleanup();
  resetOfferedIrohRoutes();
});

it("a first join's question starts on Not now, keeping Use it the visual default", async () => {
  tauri.invoke.mockResolvedValue(null);
  render(<IrohRouteConfirm />);
  await act(() => offerInviteIrohRoute("https://relay.example", ADDR));
  const ask = await screen.findByRole("alertdialog");
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Not now" })).toHaveFocus(),
  );
  expect(ask).toHaveTextContent("Use it");
});

it("a route native code refuses says so, and nothing waits to be saved", async () => {
  tauri.invoke.mockImplementation(async (command: string) => {
    if (command === "relay_iroh_route") return null;
    throw "The relay route breaks the relay policy.";
  });
  const user = userEvent.setup();
  render(<IrohRouteConfirm />);
  await act(() => offerInviteIrohRoute("https://relay.example", ADDR));
  await user.click(await screen.findByRole("button", { name: "Use it" }));
  await waitFor(() =>
    expect(toast.showHostToast).toHaveBeenCalledWith(
      "Couldn’t save the private address for relay.example. Buzz keeps using its current address.",
      "error",
    ),
  );
  expect(irohRouteChanges.snapshot()).toBeUndefined();
  const calls = tauri.invoke.mock.calls.length;
  await saveOfferedIrohRoutes(["https://relay.example"]);
  expect(tauri.invoke.mock.calls.length).toBe(calls);
});

it("a route waiting for its community to be saved is no failure", async () => {
  tauri.invoke.mockImplementation(async (command: string) => {
    if (command === "relay_iroh_route") return null;
    throw "A relay route needs a community saved in Buzz.";
  });
  const user = userEvent.setup();
  render(<IrohRouteConfirm />);
  await act(() => offerInviteIrohRoute("https://relay.example", ADDR));
  await user.click(await screen.findByRole("button", { name: "Use it" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(toast.showHostToast).not.toHaveBeenCalled();
});
