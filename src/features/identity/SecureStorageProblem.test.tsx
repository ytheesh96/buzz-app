// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import {
  SECURE_STORAGE_HELP,
  STORAGE_DENIED,
  STORAGE_UNAVAILABLE,
  SecureStorageProblem,
  secureStorageIssue,
} from "./SecureStorageProblem";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => undefined),
  isTauri: vi.fn(() => true),
}));
const close = vi.fn(async () => undefined);
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ close }),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

const linux = "Mozilla/5.0 (X11; Linux x86_64)";

it("tells a missing keyring on Linux apart from a locked one", () => {
  expect(secureStorageIssue(STORAGE_UNAVAILABLE, linux)).toBe("missing");
  expect(secureStorageIssue(STORAGE_DENIED, linux)).toBe("locked");
  // Keychain always exists, so a Mac's failure is shown as it came.
  expect(
    secureStorageIssue(STORAGE_UNAVAILABLE, "Mozilla/5.0 (Macintosh)"),
  ).toBe("other");
});

it("offers Retry, Learn how and Quit when no keyring is running", async () => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(linux);
  vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
  const retry = vi.fn();
  const user = userEvent.setup();
  render(<SecureStorageProblem error={STORAGE_UNAVAILABLE} retry={retry} />);
  expect(screen.getByRole("alert")).toHaveTextContent(/gnome-keyring/);
  await user.click(
    screen.getByRole("button", { name: "Retry secure storage access" }),
  );
  expect(retry).toHaveBeenCalledOnce();
  await user.click(screen.getByRole("button", { name: "Learn how" }));
  expect(invoke).toHaveBeenCalledWith("plugin:opener|open_url", {
    url: SECURE_STORAGE_HELP,
  });
  await user.click(screen.getByRole("button", { name: "Quit Buzz" }));
  expect(close).toHaveBeenCalledOnce();
});

it("shows any other failure as it came, without Learn how", () => {
  vi.mocked(isTauri).mockReturnValue(false);
  render(
    <SecureStorageProblem error="Another Buzz app is busy" retry={vi.fn()} />,
  );
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Another Buzz app is busy",
  );
  expect(screen.queryByRole("button", { name: "Learn how" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Quit Buzz" })).toBeNull();
});
