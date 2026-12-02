// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import userEvent from "@testing-library/user-event";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ReviewViewer } from "./ReviewViewer";

afterEach(cleanup);

function Viewer({ onClose }: { onClose(): void }) {
  const [open, setOpen] = useState(true);
  return (
    <ReviewViewer
      title="Agent desktop"
      actions={<button type="button">Take over</button>}
      stage={
        // A stage that owns Escape, as a remote desktop under control does.
        <button
          type="button"
          onKeyDown={(event) => {
            if (event.key === "Escape") event.preventDefault();
          }}
        >
          Desktop
        </button>
      }
      aside={{
        title: "Conversation",
        open,
        onOpenChange: setOpen,
        content: <textarea aria-label="Message" />,
      }}
      onClose={onClose}
    />
  );
}

it("shows the caller's header, stage and side pane, and closes on request", async () => {
  const onClose = vi.fn();
  render(<Viewer onClose={onClose} />);
  const dialog = screen.getByRole("dialog", { name: "Agent desktop" });
  expect(dialog).toHaveTextContent("Agent desktop");
  expect(screen.getByRole("button", { name: "Take over" })).toBeVisible();
  expect(screen.getByRole("textbox", { name: "Message" })).toBeVisible();

  await userEvent.click(
    screen.getByRole("button", { name: "Hide conversation" }),
  );
  expect(
    screen.queryByRole("textbox", { name: "Message" }),
  ).not.toBeInTheDocument();
  await userEvent.click(
    screen.getByRole("button", { name: "Show conversation" }),
  );
  expect(screen.getByRole("textbox", { name: "Message" })).toBeVisible();

  await userEvent.click(
    screen.getByRole("button", { name: "Close fullscreen viewer" }),
  );
  await waitFor(() => expect(onClose).toHaveBeenCalled());
});

it("leaves Escape to a stage that handles it, and closes on it elsewhere", async () => {
  const onClose = vi.fn();
  render(<Viewer onClose={onClose} />);
  screen.getByRole("button", { name: "Desktop" }).focus();
  await userEvent.keyboard("{Escape}");
  expect(onClose).not.toHaveBeenCalled();
  screen.getByRole("textbox", { name: "Message" }).focus();
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(onClose).toHaveBeenCalled());
});

it("has no pane toggle without a side pane", () => {
  render(
    <ReviewViewer title="Desktop" stage={<p>Stage</p>} onClose={() => {}} />,
  );
  expect(screen.getByText("Stage")).toBeVisible();
  expect(
    screen.queryByRole("button", { name: /conversation/ }),
  ).not.toBeInTheDocument();
});
