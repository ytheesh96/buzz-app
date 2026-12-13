import { test, expect } from "./source-fixture.mjs";

// The self-hosted type's Settings tab has visually hidden, absolutely
// positioned labels and inputs (Select, Switch). They must stay inside the
// details scroller: left to the panel, they overflow it, and a host that
// scrolls (a channel's panel card) scrolls the whole panel up past them,
// leaving the scroller short with empty space below it.
test("an agent's Settings tab scrolls to its end inside its panel", async ({
  page,
}) => {
  await page.setViewportSize({ width: 600, height: 900 });
  await page.goto("/tests/fixtures/agent-library.html?thinking=self-hosted", {
    waitUntil: "domcontentloaded",
  });
  await page.getByRole("gridcell", { name: "Ada", exact: true }).click();
  await page.getByRole("tab", { name: "Settings", exact: true }).click();
  const remove = page.getByRole("button", {
    name: "Delete agent",
    exact: true,
  });
  await expect(remove).toBeAttached();

  const scroller = page.locator("aside [class*='detailsScroll']");
  // Nothing in the details reaches outside the panel's own box.
  expect(
    await scroller.evaluate((element) => {
      const panel = element.parentElement;
      return panel ? panel.scrollHeight - panel.clientHeight : -1;
    }),
  ).toBeLessThanOrEqual(1);

  // Host the panel as a panel card does, in a column that scrolls, and wheel
  // past the end of the details: the host has nothing to scroll.
  const host = await scroller.evaluateHandle((element) => {
    const pane = element.parentElement?.parentElement;
    if (!pane) throw new Error("Missing panel host");
    Object.assign(pane.style, {
      display: "flex",
      flexDirection: "column",
      overflow: "auto",
    });
    return pane;
  });
  const box = await scroller.boundingBox();
  if (!box) throw new Error("Missing details scroller");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let step = 0; step < 12; step++) await page.mouse.wheel(0, 400);
  await expect
    .poll(() =>
      scroller.evaluate(
        (element) =>
          element.scrollHeight - element.clientHeight - element.scrollTop,
      ),
    )
    .toBeLessThanOrEqual(1);
  expect(await host.evaluate((element) => element.scrollTop)).toBe(0);
  const end = await scroller.evaluate(
    (element) => element.getBoundingClientRect().bottom,
  );
  expect(end).toBeGreaterThan(900 - 2);
  await expect(remove).toBeInViewport({ ratio: 1 });
});
