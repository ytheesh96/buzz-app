import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test } from "./playwright-test.mjs";
import { createServer } from "./vite-server.mjs";

const native = new URL("../../src-tauri/", import.meta.url);
let server;
let html;
let policy;

test.beforeAll(async () => {
  html = await readFile(new URL("script-frame.html", native), "utf8");
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  policy = (await readFile(new URL("script-frame.csp", native), "utf8"))
    .trim()
    .replace(
      "<page script>",
      `sha256-${createHash("sha256").update(script).digest("base64")}`,
    );
  server = await createServer({
    configFile: false,
    envFile: false,
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, hmr: false, watch: null },
  });
  await server.listen();
});
test.afterAll(() => server?.close());

/** Opens the fixture; returns what reached any address but the app's. */
async function open(page, started = "connected") {
  const reached = [];
  await page.route("https://*.example.org/**", (route) => {
    if (route.request().url() === "https://frame.example.org/script")
      return route.fulfill({
        contentType: "text/html",
        headers: { "Content-Security-Policy": policy },
        body: html,
      });
    reached.push(route.request().url());
    return route.fulfill({
      headers: { "Access-Control-Allow-Origin": "*" },
      body: "reached",
    });
  });
  await page.goto(
    `http://127.0.0.1:${server.httpServer.address().port}/tests/browser/script-frame.html`,
  );
  await expect(page.locator("output")).toHaveText(started);
  return reached;
}

test("a frame runs its plugin's script and talks through its port", async ({
  page,
}) => {
  await open(page);
  const bar = page
    .frameLocator('iframe[title="Example script"]')
    .getByRole("button");
  await page.evaluate(() => window.post({ bars: 3 }));
  await expect(bar).toHaveText("Bars: 3");

  // It gets no input until the plugin asks, which starts a new frame.
  const press = async () => {
    const box = await page.locator("iframe").boundingBox();
    await page.mouse.click(box.x + 20, box.y + 18);
  };
  await press();
  await page.keyboard.press("Tab");
  await expect(page.getByLabel("Outside")).toBeFocused();
  await page.evaluate(() => window.interact(true));
  await expect(page.locator("output")).toHaveText(
    /^connected\s+disconnected\s+connected$/,
  );
  await page.evaluate(() => window.post({ bars: 4 }));
  await expect(bar).toHaveText("Bars: 4");
  await press();
  await expect(page.locator("output")).toContainText('{"picked":"Bars: 4"}');

  // Other code gets a new frame and port, and only the port carries messages.
  await page.evaluate(() => window.run("noise"));
  await expect(page.locator("output")).toHaveText(
    /disconnected\s+connected\s+"ran"$/,
  );
  await expect(bar).toHaveCount(0);
  await expect(page).toHaveTitle("Script frames");

  await page.evaluate(() => window.run("broken"));
  await expect(page.locator("output")).toContainText("failed: script");
  await expect(page.locator("iframe")).toHaveCount(0);
});

test("a frame whose input is turned off can't take the keyboard back", async ({
  page,
}) => {
  await open(page);
  await page.evaluate(() => window.interact(true));
  await page.evaluate(() => window.run("grabbing"));
  await expect(page.locator("output")).toHaveText(/disconnected\s+connected$/);
  await page
    .frameLocator('iframe[title="Example script"]')
    .getByRole("textbox")
    .click();
  await page.keyboard.type("a");
  await expect(page.locator("output")).toContainText('{"typed":"a"}');

  await page.evaluate(() => window.interact(false));
  const outside = page.getByLabel("Outside");
  await outside.click();
  await page.keyboard.type("only for the page", { delay: 20 });
  await expect(outside).toHaveValue("only for the page");
  expect(await page.locator("output").textContent()).not.toContain("only");
});

test("a frame that has ended posts nothing to the page's other listeners", async ({
  page,
}) => {
  await open(page);
  await page.evaluate(() => window.run("parting"));
  await expect(page.locator("output")).toContainText("failed: script");
  await page.evaluate(() => new Promise((done) => setTimeout(done, 200)));
  await expect(page).toHaveTitle("Script frames");
});

test("a frame's script reaches nothing but its port", async ({ page }) => {
  const reached = await open(page);
  await page.evaluate(() => window.run("attempts"));
  await expect(page.locator("output")).toHaveText(/disconnected\s+connected$/);
  const entries = await page.evaluate(() => history.length);
  await page.evaluate(() => window.post("https://api.example.org/"));
  await expect(page.locator("output")).toContainText("{");
  const log = await page.locator("output").textContent();
  expect(JSON.parse(log.slice(log.indexOf("{")))).toEqual({
    "plain code": "allowed",
    page: "refused",
    localStorage: "refused",
    sessionStorage: "refused",
    cookies: "refused",
    fetch: "refused",
    module: "refused",
    worker: "refused",
    image: "refused",
    "image it holds": "allowed",
    popup: "refused",
    "peer connection": "refused",
    "nested frame's window": "refused",
    "history.back": "refused",
    "history.forward": "refused",
    "history.go": "refused",
    "history.pushState": "refused",
    "history.replaceState": "refused",
    navigation: "refused",
    "document.open": "refused",
    "link menu": "refused",
  });
  expect(await page.evaluate(() => history.length)).toBe(entries);
  expect(reached).toEqual([]);
});

test("a frame that can still move the app's history doesn't start", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const go = { value: History.prototype.go, configurable: false };
    Object.defineProperty(History.prototype, "go", go);
  });
  await open(page, "failed: unavailable");
});

test("a frame doesn't start where Buzz can't step past its entries", async ({
  page,
}) => {
  await page.addInitScript(() => delete window.navigation);
  await open(page, "failed: unavailable");
});

test("a view closes after its frame added entries to Back", async ({
  page,
}) => {
  await open(page);
  const target = (pageId) => ({
    version: 1,
    kind: "page",
    pluginId: "example",
    pageId,
  });
  const showing = () =>
    page.evaluate(() => window.visits.snapshot().current.target.pageId);
  await page.evaluate((next) => window.visits.push(next), target("start"));
  for (const pane of ["first", "second"]) {
    await page.evaluate((next) => window.visits.push(next), target(pane));
    const entries = await page.evaluate(() => history.length);
    await page.evaluate(() => window.run("chart"));
    await page.evaluate(() => window.run("fragments"));
    await expect
      .poll(() => page.evaluate(() => history.length))
      .toBeGreaterThan(entries);
    expect(await showing()).toBe(pane);
    await page.evaluate((next) => {
      const { current } = window.visits.snapshot();
      window.visits.dismiss([current.id], next);
    }, target("start"));
    await expect.poll(showing).toBe("start");
  }
  // The browser's own Back then never shows a closed view.
  const shown = await page.evaluate(async () => {
    const seen = [];
    while (window.visits.snapshot().canGoBack) {
      const moved = new Promise((done) =>
        window.addEventListener("popstate", done, { once: true }),
      );
      history.back();
      await moved;
      const { target } = window.visits.snapshot().current;
      seen.push(target.pageId ?? target.kind);
    }
    return seen;
  });
  expect(shown).toEqual(["home"]);
});

test("a frame that leaves its page is removed, though its cleanup throws", async ({
  page,
}) => {
  await open(page);
  await page.evaluate(() => window.run("leaving"));
  await expect(page.locator("output")).toHaveText(/disconnected\s+connected$/);
  await page.evaluate(() => window.post("https://frame.example.org/script"));
  await expect(page.locator("output")).toContainText("failed: left");
  await expect(page.locator("iframe")).toHaveCount(0);
});
