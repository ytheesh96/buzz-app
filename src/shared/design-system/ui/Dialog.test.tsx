// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, expect, test, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useEffect, useState } from "react";
import { Dialog } from "./Dialog";

afterEach(cleanup);

// The portal attaches the popup a few commits after opening. A close inside
// that window must still unmount, or the closed backdrop keeps taking clicks.
test.each([0, 1, 2])(
  "a dialog closed %i commits after it opens still unmounts",
  async (commits) => {
    let flash = () => {};
    function Example() {
      const [open, setOpen] = useState(false);
      const [closeIn, setCloseIn] = useState(-1);
      flash = () => {
        setCloseIn(commits);
        setOpen(true);
      };
      useEffect(() => {
        if (!open || closeIn < 0) return;
        if (closeIn > 0) {
          setCloseIn(closeIn - 1);
          return;
        }
        setCloseIn(-1);
        setOpen(false);
      }, [open, closeIn]);
      return <Dialog open={open} onOpenChange={setOpen} title="Settings" />;
    }
    render(<Example />);

    act(() => flash());

    await waitFor(() => {
      expect(document.querySelector(".buzz-dialog-backdrop")).toBeNull();
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  },
);

/** One press of the mouse, the `count`th in a row, as the browser counts them. */
function press(target: Element, count: number) {
  const mouse = { button: 0, detail: count };
  fireEvent.pointerDown(target, { ...mouse, pointerType: "mouse" });
  fireEvent.mouseDown(target, mouse);
  fireEvent.pointerUp(target, { ...mouse, pointerType: "mouse" });
  fireEvent.mouseUp(target, mouse);
  fireEvent.click(target, mouse);
}

test("the second click of the double click that opened a dialog leaves it open", async () => {
  const onOpenChange = vi.fn();
  render(<Dialog open onOpenChange={onOpenChange} title="Settings" />);
  await screen.findByRole("dialog");
  const backdrop = document.querySelector(".buzz-dialog-backdrop") as Element;

  press(backdrop, 2);
  expect(onOpenChange).not.toHaveBeenCalled();

  press(backdrop, 1);
  expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
});
