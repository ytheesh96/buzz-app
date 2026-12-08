import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";

test.use({ pluginFixtures: true });

const inView = (locator) =>
  locator.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return box.top >= 0 && box.bottom <= window.innerHeight;
  });

test("a draft's link previews scroll in place and never push the input or Send out of the window", async ({
  page,
  app,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await open(page, app);
  const composer = page.getByRole("textbox", {
    name: "Message #Alpha",
    exact: true,
  });
  const send = page.getByRole("button", { name: "Send message" });
  await composer.click();
  await composer.pressSequentially(
    [1, 2, 3, 4, 5, 6].map((n) => `https://pages.example/${n}`).join(" "),
  );
  const previews = page
    .locator("[data-link-previews]")
    .filter({ has: page.locator("[data-page-card]") });
  const cards = previews.locator("[data-page-card]");
  await expect(cards).toHaveCount(3);
  await previews.getByRole("button", { name: "Show 3 more previews" }).click();
  await expect(cards).toHaveCount(6);

  // Six cards are far taller than the window allows, so the group scrolls.
  expect(await inView(composer)).toBe(true);
  expect(await inView(send)).toBe(true);

  // The fold button at the end of the list is reached by scrolling the group.
  const fewer = previews.getByRole("button", { name: "Show fewer previews" });
  await fewer.scrollIntoViewIfNeeded();
  expect(
    await previews.evaluate((element) => element.scrollTop),
  ).toBeGreaterThan(0);
  expect(await inView(composer)).toBe(true);
  await page.screenshot({ path: test.info().outputPath("expanded.png") });
  await fewer.click();
  await expect(cards).toHaveCount(3);
  expect(await inView(send)).toBe(true);
});
