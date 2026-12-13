// The agent desktop viewer's connection lifecycle.
import { afterEach, beforeEach, test, vi } from "vitest";
import assert from "node:assert/strict";

// noVNC needs a real canvas; these tests stop before it would draw.
vi.mock("@novnc/novnc", () => ({ default: class {} }));

const { createDesktop } = await import("./desktop.js");

const hadDocument = "document" in globalThis;
beforeEach(() => {
  const stub = () => ({
    setAttribute() {},
    style: {},
    addEventListener() {},
    removeEventListener() {},
    appendChild() {},
    remove() {},
  });
  globalThis.document ??= { createElement: stub };
});
afterEach(() => {
  if (!hadDocument) delete globalThis.document;
});

function setup() {
  const h = (type, props, ...children) => ({
    type,
    props: { ...props, children },
  });
  // Each desktop.view request waits until the test settles it.
  const views = [];
  const desktop = createDesktop({
    React: { createElement: h },
    client: {
      call: (method) =>
        method === "desktop.view"
          ? new Promise((resolve, reject) => views.push({ resolve, reject }))
          : Promise.resolve({}),
      resolveUrlsForAgent: async () => [],
    },
    ctx: { effect: () => {} },
    uiKit: { h, Note: () => null },
    Btn: () => null,
    Icon: () => null,
  });
  return { viewer: desktop.desktopViewer("a".repeat(64)), views };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test("reopening while the first open is still pending connects again", async () => {
  const { viewer, views } = setup();

  const first = viewer.open();
  await tick();
  assert.equal(views.length, 1);
  viewer.disconnect(); // the popup closed before desktop.view answered
  const second = viewer.open();
  await tick();
  assert.equal(views.length, 2);
  assert.equal(viewer.snapshot().status, "connecting");

  // The overtaken request answering later doesn't touch the new one.
  views[0].reject(new Error("first view gone"));
  await first;
  assert.equal(viewer.snapshot().status, "connecting");
  assert.equal(viewer.snapshot().error, "");

  views[1].reject(new Error("no desktop"));
  await second;
  assert.equal(viewer.snapshot().status, "off");
  assert.equal(viewer.snapshot().error, "no desktop");
});
