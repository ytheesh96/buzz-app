// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { LoadStatusIndicator } from "./LoadStatusIndicator";

afterEach(cleanup);

it("preserves a callback buttonRef cleanup function on unmount", () => {
  const onCleanup = vi.fn();
  const seen: (HTMLButtonElement | null)[] = [];
  const buttonRef = (element: HTMLButtonElement | null) => {
    seen.push(element);
    return onCleanup;
  };
  const view = render(
    <LoadStatusIndicator
      state="error"
      label="Retry activity"
      reason="Could not load activity."
      buttonRef={buttonRef}
      onRetry={() => {}}
    />,
  );
  expect(seen).toHaveLength(1);
  expect(seen[0]).toBeInstanceOf(HTMLButtonElement);
  expect(onCleanup).not.toHaveBeenCalled();

  view.unmount();
  expect(onCleanup).toHaveBeenCalledTimes(1);
  expect(seen).toHaveLength(1);
});
