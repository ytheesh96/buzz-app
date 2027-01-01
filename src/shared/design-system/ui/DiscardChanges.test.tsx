// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, expect, test, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef } from "react";
import { Dialog } from "./Dialog";
import { useDiscardStep } from "./DiscardChanges";
import { Input } from "./Input";

afterEach(cleanup);

test("useDiscardStep exits confirmation when dirty clears and does not resurrect it later", async () => {
  const user = userEvent.setup();
  const onDiscard = vi.fn();
  function Example({ dirty }: { dirty: boolean }) {
    const first = useRef<HTMLInputElement>(null);
    const discard = useDiscardStep({
      dirty,
      returnFocus: first,
      description: "Unsaved draft.",
      backLabel: "Back to editor",
      onDiscard,
    });
    return (
      <Dialog
        open
        onOpenChange={(next) => {
          if (!next) discard.requestClose();
        }}
        step={{ key: "edit", scale: 1.05 }}
        title="Edit item"
        initialFocus={first}
        {...discard.dialogProps}
      >
        {discard.active ? null : <Input ref={first} aria-label="First" />}
      </Dialog>
    );
  }
  const view = render(<Example dirty />);
  await user.keyboard("{Escape}");
  expect(screen.getByRole("dialog")).toHaveAccessibleName("Discard changes?");
  expect(screen.getByRole("button", { name: "Keep editing" })).toHaveFocus();

  view.rerender(<Example dirty={false} />);
  expect(screen.getByRole("dialog")).toHaveAccessibleName("Edit item");
  expect(screen.getByRole("textbox", { name: "First" })).toHaveFocus();

  // Becoming dirty again must not pop back to the earlier discard prompt.
  view.rerender(<Example dirty />);
  expect(screen.getByRole("dialog")).toHaveAccessibleName("Edit item");
  expect(onDiscard).not.toHaveBeenCalled();
});
