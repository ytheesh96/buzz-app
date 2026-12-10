// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { lazyComponent } from "./lazy-component";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("offers a retry when the code doesn't load, then shows at once", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const load = vi
    .fn()
    .mockRejectedValueOnce(new Error("Failed to fetch"))
    .mockResolvedValue(({ name }: { name: string }) => <p>Hello {name}</p>);
  const Greeting = lazyComponent<{ name: string }>(load);
  const { unmount } = render(<Greeting name="Ada" />);

  expect(await screen.findByRole("alert")).toHaveTextContent("didn’t load");
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("Hello Ada")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).toBeNull();

  unmount();
  render(<Greeting name="Grace" />);
  expect(screen.getByText("Hello Grace")).toBeInTheDocument();
});
