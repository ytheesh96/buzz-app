import { hoverMessage } from "./message-actions.mjs";
import { fileURLToPath } from "node:url";
import { test, expect } from "./fixture.mjs";
import { open } from "./timeline.mjs";

test.use({ developmentReact: true });

// A broken image is visible too.
const expectPoster = (scope) =>
  expect
    .poll(() =>
      scope
        .locator("[data-video-preview] img")
        .evaluate((image) => image.naturalWidth),
    )
    .toBeGreaterThan(0);

test("channel thread hands off to a stable video viewer", async ({
  page,
  app,
}) => {
  await page.route("**/api/relay/primary/media?**", (route) =>
    route.fulfill({
      path: fileURLToPath(
        new URL(
          "../fixtures/message-gallery/assets/sample.mp4",
          import.meta.url,
        ),
      ),
      contentType: "video/mp4",
    }),
  );
  await open(page, app);
  const event = app.append(
    "primary",
    "alpha",
    "Thread video",
    true,
    true,
    undefined,
    undefined,
    [["imeta", "url https://primary.example/media/sample.mp4", "m video/mp4"]],
  );
  const row = page
    .getByRole("region", { name: "Channel message history" })
    .locator(`[data-message-id="${event.id}"]`);
  await hoverMessage(row);
  await row.getByRole("button", { name: "Reply", exact: true }).click();
  const thread = page.getByRole("complementary", {
    name: "Thread",
    exact: true,
  });
  await expect(thread.getByText("Thread video", { exact: true })).toBeVisible();
  await expectPoster(thread);
  await thread.locator("[data-video-preview]").hover();
  await expect
    .poll(() => thread.locator("video").evaluate((video) => video.readyState))
    .toBeGreaterThanOrEqual(1);
  await thread.getByRole("button", { name: "Open video fullscreen" }).click();
  const dialog = page.getByRole("dialog", { name: "Video review" });
  await expect(dialog).toBeVisible();
  await expect(dialog).not.toHaveAttribute("data-review-opening");
  await expect(dialog).not.toHaveAttribute("data-review-pending");
  await expect
    .poll(() =>
      dialog
        .locator("video[data-review-media]")
        .evaluate((video) => video.currentTime),
    )
    .toBeGreaterThan(0.5);
  await dialog.getByRole("button", { name: "Close fullscreen viewer" }).click();
  await expect(dialog).toHaveCount(0);
});

test("a cross-origin clip keeps its preview after releasing the player", async ({
  page,
  app,
}) => {
  const url = "https://clips.example/preview.mp4";
  await page.route(url, (route) =>
    route.fulfill({
      path: fileURLToPath(
        new URL(
          "../fixtures/message-gallery/assets/sample.mp4",
          import.meta.url,
        ),
      ),
      contentType: "video/mp4",
    }),
  );
  await open(page, app);
  await page.mouse.move(0, 0);
  const clip = app.append(
    "primary",
    "alpha",
    "External clip",
    true,
    true,
    undefined,
    undefined,
    [["imeta", `url ${url}`, "m video/mp4", "dim 320x180"]],
  );
  const tile = page.locator(
    `[data-message-id="${clip.id}"] [data-video-preview]`,
  );
  await expect(tile.locator("img, canvas")).toBeVisible();
  await expect(tile.locator("video")).not.toHaveAttribute("src");
  await tile.hover();
  await tile.getByRole("button", { name: "Play video", exact: true }).click();
  await expect
    .poll(() => tile.locator("video").evaluate((video) => video.currentTime))
    .toBeGreaterThan(0.2);
});

// Hold speculative reads open. Choosing a clip should still play it, even
// if the browser has not loaded a single poster in the grid.
test("plays past stalled previews through the last clip of a gallery", async ({
  page,
  app,
}) => {
  const held = Promise.withResolvers();
  const selected = Promise.withResolvers();
  const reads = new Set();
  const path = fileURLToPath(
    new URL("../fixtures/message-gallery/assets/sample.mp4", import.meta.url),
  );
  await page.route("**/api/relay/primary/media?**", async (route) => {
    const url = new URL(route.request().url()).searchParams.get("url");
    reads.add(url);
    if (url.endsWith("clip-4.mp4")) await selected.promise;
    else if (!url.endsWith("clip-5.mp4") && !url.endsWith("clip-6.mp4"))
      await held.promise;
    await route.fulfill({ path, contentType: "video/mp4" });
  });
  await open(page, app);
  const root = app.append("primary", "alpha", "Clips", true);
  const video = (name) => [
    "imeta",
    `url https://primary.example/media/${name}.mp4`,
    "m video/mp4",
    "dim 320x180",
  ];
  for (let i = 0; i < 8; i++)
    app.append(
      "primary",
      "alpha",
      `Reply ${i}`,
      false,
      true,
      root.id,
      undefined,
      [video(`reply-${i}`)],
    );
  app.append(
    "primary",
    "alpha",
    "Six more",
    false,
    true,
    root.id,
    undefined,
    Array.from({ length: 6 }, (_, i) => video(`clip-${i + 1}`)),
  );
  const row = page
    .getByRole("region", { name: "Channel message history" })
    .locator(`[data-message-id="${root.id}"]`);
  try {
    await hoverMessage(row);
    await row.getByRole("button", { name: "Reply", exact: true }).click();
    const thread = page.getByRole("complementary", {
      name: "Thread",
      exact: true,
    });
    const more = thread.getByRole("link", { name: /^View all 6/ });
    // The reply button can end up over a tile when the drawer opens.
    // A hovered video requests playback separately from speculative reads.
    await page.mouse.move(0, 0);
    await more.scrollIntoViewIfNeeded();
    await expect.poll(() => reads.size).toBeGreaterThan(0);
    // Virtualization can cancel a read to make room for another as we
    // scroll. Only the previews still loading count toward the budget.
    const previews = thread.locator("video[src]");
    await expect(previews).toHaveCount(3);
    await more.click();
    const dialog = page.getByRole("dialog", { name: "Video review" });
    const shown = dialog.locator("video[data-review-media]");
    const waiting = dialog
      .getByRole("status")
      .filter({ hasText: /loading video/i });
    await expect(waiting).toBeVisible();
    selected.resolve();
    for (let index = 4; index <= 6; index++) {
      if (index > 4)
        await dialog.getByRole("button", { name: "Next media" }).click();
      await expect(shown).toHaveAttribute(
        "src",
        new RegExp(`clip-${index}\\.mp4`),
      );
      await expect
        .poll(() => shown.evaluate((v) => v.currentTime))
        .toBeGreaterThan(0.2);
      await expect(waiting).toHaveCount(0);
      if (index === 4) {
        await shown.hover();
        await dialog
          .locator("[data-video-controls][data-review-chrome]")
          .getByRole("button", { name: "Playback speed: 1x" })
          .click();
        await page.getByRole("menuitemradio", { name: "1.5x" }).click();
      }
      await expect.poll(() => shown.evaluate((v) => v.playbackRate)).toBe(1.5);
    }
  } finally {
    selected.resolve();
    held.resolve();
  }
});

test("media viewer virtualizes a long thread and jumps to an unmounted collapsed-branch marker", async ({
  page,
  app,
}) => {
  await page.route("**/api/relay/primary/media?**", (route) =>
    route.fulfill({
      path: fileURLToPath(
        new URL(
          "../fixtures/message-gallery/assets/sample.mp4",
          import.meta.url,
        ),
      ),
      contentType: "video/mp4",
    }),
  );
  await open(page, app);
  const root = app.append(
    "primary",
    "alpha",
    "Long review video",
    true,
    true,
    undefined,
    undefined,
    [["imeta", "url https://primary.example/media/sample.mp4", "m video/mp4"]],
  );
  let nearBranchParent;
  let farBranchParent;
  for (let i = 0; i < 150; i++) {
    const reply = app.append(
      "primary",
      "alpha",
      `Review comment ${i}`,
      false,
      false,
      root.id,
    );
    if (i === 1) nearBranchParent = reply;
    if (i === 135) farBranchParent = reply;
  }
  for (let j = 0; j < 24; j++) {
    app.append(
      "primary",
      "alpha",
      `Near branch reply ${j}`,
      false,
      false,
      root.id,
      nearBranchParent.id,
    );
  }
  const nearMarker = app.append(
    "primary",
    "alpha",
    "⏱ 0:00 — On-screen branch marker",
    false,
    false,
    root.id,
    nearBranchParent.id,
    [["buzz:media", "https://primary.example/media/sample.mp4"]],
  );
  const nestedMarker = app.append(
    "primary",
    "alpha",
    "⏱ 0:01 — Far nested marker",
    false,
    false,
    root.id,
    farBranchParent.id,
    [["buzz:media", "https://primary.example/media/sample.mp4"]],
  );
  const row = page
    .getByRole("region", { name: "Channel message history" })
    .locator(`[data-message-id="${root.id}"]`);
  await hoverMessage(row);
  await row.getByRole("button", { name: "Reply", exact: true }).click();
  const thread = page.getByRole("complementary", {
    name: "Thread",
    exact: true,
  });
  // Open the video fullscreen from the thread root (scroll to top so root is visible).
  const threadScroller = thread.locator("[data-message-scroller]");
  await threadScroller.evaluate((el) => {
    el.scrollTop = 0;
  });
  await expect(
    thread.getByText("Long review video", { exact: true }),
  ).toBeVisible();
  await expectPoster(thread);
  await thread.getByRole("button", { name: "Open video fullscreen" }).click();

  const dialog = page.getByRole("dialog", { name: "Video review" });
  await expect(dialog).toBeVisible();
  const comments = dialog.getByRole("region", { name: "Media comments" });
  // All pages load so every video marker is available, while DOM stays windowed.
  await expect(
    comments.locator('ol[data-total-top-level="150"]'),
  ).toBeVisible();
  await expect(dialog.getByText("176", { exact: true })).toBeVisible();
  // Opened from the thread root: stays at the oldest comment after eager paging.
  await expect(
    comments.getByText("Review comment 0", { exact: true }),
  ).toBeVisible();
  const initialMounted = await comments.locator("[data-owner]").count();
  expect(initialMounted).toBeGreaterThan(0);
  expect(initialMounted).toBeLessThan(60);
  await expect(
    comments.locator(`[data-review-comment="${nestedMarker.id}"]`),
  ).toHaveCount(0);

  // Clicking a marker inside an on-screen collapsed branch flushes the branch
  // expansion before scrolling so the target lands in view instead of overshooting.
  const onScreenMarker = dialog.getByRole("button", { name: /^Seek to 0:00,/ });
  await expect(onScreenMarker).toBeVisible();
  await onScreenMarker.click();
  const nearTarget = comments.locator(
    `[data-review-comment="${nearMarker.id}"]`,
  );
  await expect(nearTarget).toBeVisible();
  await expect(nearTarget).toHaveAttribute("data-selected", "true");
  await expect
    .poll(() =>
      comments.evaluate((pane, id) => {
        const node = pane.querySelector(`[data-review-comment="${id}"]`);
        if (!node) return null;
        const port = pane.getBoundingClientRect();
        const box = node.getBoundingClientRect();
        return {
          inView: box.top >= port.top - 2 && box.bottom <= port.bottom + 2,
          bottomGap: Math.abs(port.bottom - box.bottom),
        };
      }, nearMarker.id),
    )
    .toEqual({ inView: true, bottomGap: expect.any(Number) });

  // Then click the far marker inside an unmounted collapsed branch.
  const marker = dialog.getByRole("button", { name: /^Seek to 0:01,/ });
  await expect(marker).toBeVisible();
  await marker.click();

  const target = comments.locator(`[data-review-comment="${nestedMarker.id}"]`);
  await expect(target).toBeVisible();
  await expect(target).toHaveAttribute("data-selected", "true");
  await expect(target).toContainText("Far nested marker");
  // An unmounted comment jumped to from above lands at the bottom edge, matching
  // `scrollIntoView({ block: "nearest" })`.
  await expect
    .poll(() =>
      comments.evaluate((pane, id) => {
        const node = pane.querySelector(`[data-review-comment="${id}"]`);
        if (!node) return null;
        const port = pane.getBoundingClientRect();
        const box = node.getBoundingClientRect();
        return {
          inView: box.top >= port.top - 2 && box.bottom <= port.bottom + 2,
          bottomGap: Math.abs(port.bottom - box.bottom),
        };
      }, nestedMarker.id),
    )
    .toEqual({ inView: true, bottomGap: expect.any(Number) });
  const landedGap = await comments.evaluate((pane, id) => {
    const node = pane.querySelector(`[data-review-comment="${id}"]`);
    return Math.abs(
      pane.getBoundingClientRect().bottom - node.getBoundingClientRect().bottom,
    );
  }, nestedMarker.id);
  expect(landedGap).toBeLessThanOrEqual(24);
  // If the selected comment grows (e.g. an image without dimensions loads),
  // its entire height stays inside the viewport.
  await comments.evaluate((pane, id) => {
    const node = pane.querySelector(`[data-review-comment="${id}"]`);
    const spacer = document.createElement("div");
    spacer.style.height = "200px";
    node.append(spacer);
  }, nestedMarker.id);
  await expect
    .poll(() =>
      comments.evaluate((pane, id) => {
        const node = pane.querySelector(`[data-review-comment="${id}"]`);
        if (!node) return false;
        const port = pane.getBoundingClientRect();
        const box = node.getBoundingClientRect();
        return box.top >= port.top - 2 && box.bottom <= port.bottom + 2;
      }, nestedMarker.id),
    )
    .toBe(true);
  // DOM remains bounded after jumping deep into the thread.
  expect(await comments.locator("[data-owner]").count()).toBeLessThan(60);

  // Focusing a control inside an offscreen comment and pressing Tab must move
  // focus to the next control in that row instead of unmounting it on focusout.
  await comments.evaluate((pane) => {
    pane.scrollTop = 0;
  });
  const firstComment = comments
    .locator("[data-review-comment]")
    .filter({ hasText: "Review comment 0" });
  await expect(firstComment).toBeVisible();
  const firstCommentId = await firstComment.getAttribute("data-review-comment");
  expect(firstCommentId).toBeTruthy();
  await hoverMessage(firstComment);
  const copyLink = firstComment.getByRole("button", {
    name: "Copy link",
    exact: true,
  });
  await copyLink.focus();
  await expect(copyLink).toBeFocused();
  const portBox = await comments.boundingBox();
  expect(portBox).not.toBeNull();
  await page.mouse.move(
    portBox.x + portBox.width / 2,
    portBox.y + portBox.height / 2,
  );
  for (let i = 0; i < 6; i++) {
    await page.mouse.wheel(0, 800);
  }
  await expect
    .poll(() =>
      comments.evaluate((pane, id) => {
        const node = pane.querySelector(`[data-review-comment="${id}"]`);
        if (!node) return null;
        return {
          scrollTop: pane.scrollTop,
          aboveViewport:
            node.getBoundingClientRect().bottom <
            pane.getBoundingClientRect().top - 500,
        };
      }, firstCommentId),
    )
    .toEqual({ scrollTop: expect.any(Number), aboveViewport: true });
  await page.keyboard.press("Tab");
  await expect(
    firstComment.getByRole("button", {
      name: "More message actions",
      exact: true,
    }),
  ).toBeFocused();
});

test.describe("public channel preview", () => {
  test.use({ openSearch: true, productionBroker: true });

  test("keeps a thread reply video open without joining the channel", async ({
    page,
    app,
  }) => {
    await page.route("**/api/relay/primary/media?**", (route) =>
      route.fulfill({
        path: fileURLToPath(
          new URL(
            "../fixtures/message-gallery/assets/sample.mp4",
            import.meta.url,
          ),
        ),
        contentType: "video/mp4",
      }),
    );
    const root = app.searchTarget.tags.find(([key]) => key === "e")[1];
    app.append(
      "primary",
      app.openChannelId,
      "Public thread video",
      false,
      false,
      root,
      undefined,
      [
        [
          "imeta",
          "url https://primary.example/media/sample.mp4",
          "m video/mp4",
        ],
      ],
    );
    await page.goto(app.origin);
    await page
      .getByRole("button", { name: "Search Buzz", exact: true })
      .click();
    await page
      .getByRole("combobox", { name: "Search Buzz" })
      .fill("crew-search");
    await page
      .getByRole("option", { name: /crew-search exact public reply/ })
      .click();
    await expect(page.getByText("Join channel to send messages")).toHaveCount(
      2,
    );
    const thread = page.getByRole("complementary", {
      name: "Thread",
      exact: true,
    });
    await expect(
      thread.getByText("Public thread video", { exact: true }),
    ).toBeVisible();
    await expectPoster(thread);
    await thread.locator("[data-video-preview]").hover();
    await thread.getByRole("button", { name: "Open video fullscreen" }).click();
    const dialog = page.getByRole("dialog", { name: "Video review" });
    await expect(dialog).toBeVisible();
    await expect(dialog).not.toHaveAttribute("data-review-opening");
    await expect
      .poll(() =>
        dialog
          .locator("video[data-review-media]")
          .evaluate((video) => video.currentTime),
      )
      .toBeGreaterThan(0.5);
    await dialog
      .getByRole("button", { name: "Close fullscreen viewer" })
      .click();
    await expect(dialog).toHaveCount(0);
    await expect(
      thread.getByRole("textbox", { name: "Reply to thread", exact: true }),
    ).toHaveCount(0);
    await expect(
      thread.getByRole("button", { name: "Join", exact: true }),
    ).toBeVisible();
    await expect(
      page
        .getByRole("complementary", { name: "Sidebar", exact: true })
        .getByRole("button", { name: "open", exact: true }),
    ).toHaveCount(0);
  });
});
