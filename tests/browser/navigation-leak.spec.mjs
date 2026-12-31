import { test, expect } from "./fixture.mjs";
import { closeSettings, openSettings } from "./navigation.mjs";
import { open } from "./timeline.mjs";

test.use({ historyCounts: { alpha: 1, beta: 0 } });

const button = (page, name) => page.getByRole("button", { name, exact: true });
const composer = (page) =>
  page.getByRole("textbox", { name: "Message #Alpha", exact: true });

// Navigation aborts the previous attempt inside the next opening's click
// dispatch. A reason-less abort() made Blink mint a DOMException per abort whose
// unformatted V8 stack retained that click's target, so every Settings → Back
// kept the unmounted Settings navigation alive (about 450 nodes a cycle). jsdom
// has neither Blink's retention nor a forced GC; only Chromium exposes both
// through CDP, so WebKit is skipped rather than reported as leak-free.
test("Settings → Close releases the unmounted Settings DOM", async ({
  page,
  app,
  browserName,
}) => {
  test.skip(
    browserName !== "chromium",
    "Post-GC DOM node counts need CDP, which only Chromium exposes.",
  );
  await page.goto(app.origin);
  await button(page, "Alpha").click();
  await expect(composer(page)).toBeVisible();

  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Performance.enable");
    const nodes = async () => {
      await cdp.send("HeapProfiler.collectGarbage");
      await cdp.send("HeapProfiler.collectGarbage");
      const { metrics } = await cdp.send("Performance.getMetrics");
      return metrics.find((metric) => metric.name === "Nodes").value;
    };
    const cycle = async () => {
      await openSettings(page);
      await closeSettings(page);
      await expect(composer(page)).toBeVisible();
    };

    // The first visit warms caches that legitimately outlive it; steady state
    // starts at the second cycle. Each leaked cycle added ~450 nodes.
    await cycle();
    const warm = await nodes();
    for (let i = 0; i < 4; i++) await cycle();
    const retained = (await nodes()) - warm;
    expect(retained).toBeLessThan(100);
  } finally {
    await cdp.detach();
  }
});

test.describe("a long session", () => {
  test.use({
    productionBroker: true,
    readState: true,
    threadUnread: true,
    historyCounts: { alpha: 20, beta: 20 },
  });

  // Callbacks from one render share its whole scope. One that outlives the
  // render can hold an older one, and so on, keeping every render since launch.
  test("closed threads, followed links and left channels are released", async ({
    page,
    app,
    browserName,
  }) => {
    test.skip(
      browserName !== "chromium",
      "Post-GC object counts need CDP, which only Chromium exposes.",
    );
    await open(page, app);

    const cdp = await page.context().newCDPSession(page);
    try {
      // Each thread leaves its container element, each visit its abort signals.
      const live = async (type) => {
        const { result: prototype } = await cdp.send("Runtime.evaluate", {
          expression: `${type}.prototype`,
          objectGroup: "leak",
        });
        // One collection can leave objects that a second one frees.
        await cdp.send("HeapProfiler.collectGarbage");
        await cdp.send("HeapProfiler.collectGarbage");
        const { objects } = await cdp.send("Runtime.queryObjects", {
          prototypeObjectId: prototype.objectId,
          objectGroup: "leak",
        });
        const { result } = await cdp.send("Runtime.callFunctionOn", {
          objectId: objects.objectId,
          functionDeclaration:
            "function () { return this.filter((item) => !(item instanceof Element) || 'tabHost' in item.dataset).length; }",
          returnByValue: true,
        });
        await cdp.send("Runtime.releaseObjectGroup", { objectGroup: "leak" });
        return result.value;
      };
      const threads = page.getByRole("button", { name: /^View thread:/ });
      const thread = page.getByRole("complementary", {
        name: "Thread",
        exact: true,
      });
      const openThread = async () => {
        await threads.last().click();
        await expect(thread).toBeVisible();
        await page
          .locator(
            '.buzz-tabs-item:has([data-tab-value^="thread:"][aria-selected="true"]) > button:not([role="tab"]), button[aria-label="Close thread"]',
          )
          .click();
        await expect(thread).toBeHidden();
      };
      // A message arrives linking to the one before it, and the link is followed.
      let linked = app.append("primary", "alpha", "First linked message");
      const followLink = async () => {
        const target = linked;
        linked = app.append(
          "primary",
          "alpha",
          `See <buzz://message?channel=alpha&id=${target.id}>`,
        );
        const row = (id) =>
          page.locator(
            `[data-channel-timeline="alpha"] [data-message-id="${id}"]`,
          );
        // By keyboard: a late scroll can take a click away from the link.
        await row(linked.id)
          .getByRole("link", { name: "Fixture Reader in #Alpha", exact: true })
          .press("Enter");
        // The target takes focus once it has opened.
        await expect(row(target.id)).toBeFocused();
        await expect(row(target.id)).toBeInViewport();
      };
      const switchChannels = async () => {
        await page.locator('button[data-channel-id="beta"]').click();
        await expect(
          page.getByRole("textbox", { name: "Message #Beta", exact: true }),
        ).toBeVisible();
        await page.locator('button[data-channel-id="alpha"]').click();
        await expect(composer(page)).toBeVisible();
      };

      const kept = async (type, step) => {
        for (let i = 0; i < 3; i++) await step();
        const before = await live(type);
        for (let i = 0; i < 8; i++) await step();
        return (await live(type)) - before;
      };
      const threadsOnly = await kept("HTMLDivElement", openThread);
      // Apart from the threads alone: a new message can release what they keep.
      const threadsAndLinks = await kept("HTMLDivElement", async () => {
        await openThread();
        await followLink();
      });
      const signals = await kept("AbortSignal", switchChannels);

      expect.soft(threadsOnly, "closed threads").toBeLessThan(4);
      expect.soft(threadsAndLinks, "with followed links").toBeLessThan(4);
      expect.soft(signals, "left channels").toBeLessThan(8);
    } finally {
      await cdp.detach();
    }
  });
});
