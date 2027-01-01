// @vitest-environment jsdom
import { expect, it } from "vitest";
import { ThreadScrollController } from "./controller";
import { ThreadGeometry } from "./geometry";

const VIEW = 400;

/** A followed thread whose next live commit waits for a frame. */
async function followed() {
  let tall: HTMLElement | undefined;
  const controller = new ThreadScrollController({
    layout: new ThreadGeometry(),
    tallLatest: () => {
      const row = tall;
      tall = undefined;
      return row;
    },
  });
  const pane = document.createElement("div");
  const list = document.createElement("div");
  const row = document.createElement("article");
  list.append(row);
  pane.append(list);
  document.body.append(pane);
  let top = 0;
  Object.defineProperties(pane, {
    clientWidth: { value: 500 },
    clientHeight: { value: VIEW },
    scrollHeight: { value: 2000 },
    scrollTop: {
      get: () => top,
      set: (value: number) => {
        top = value;
      },
    },
  });
  // The latest row is taller than the view and starts 900px into the history.
  row.getBoundingClientRect = () => new DOMRect(0, 900 - top, 500, 1100);
  const detach = controller.attach(pane, list, list, null);
  const model = () => ({
    items: [{ id: "latest", estimate: 100 }],
    ownerOf: new Map<string, string>(),
    deferScrollCorrection: false,
  });
  controller.commit(model(), new Set(), true);
  controller.markLanded();
  controller.followLatest();
  await Promise.resolve();
  controller.commit(model(), new Set(), true);
  return {
    controller,
    model,
    pane,
    openTall: () => {
      tall = row;
    },
    detach: () => {
      detach();
      pane.remove();
    },
  };
}

it("keeps tall details at their start when a re-pin finds a waiting commit", async () => {
  const h = await followed();
  h.openTall();
  h.controller.repinner()();
  expect(h.pane.scrollTop).toBe(900);
  expect(h.controller.following).toBe(false);
  h.detach();
});

it("re-pins a thread that a browser clamp stopped following", async () => {
  const h = await followed();
  h.pane.scrollTop = 1000;
  h.pane.dispatchEvent(new Event("scroll"));
  expect(h.controller.following).toBe(false);
  h.controller.repinner()();
  expect(h.pane.scrollTop).toBe(2000 - VIEW);
  expect(h.controller.following).toBe(true);
  h.detach();
});

it("keeps tall details that showed between two re-pins of one release", async () => {
  const h = await followed();
  const repin = h.controller.repinner();
  repin();
  h.openTall();
  h.controller.commit(h.model(), new Set(), true, { immediate: true });
  expect(h.pane.scrollTop).toBe(900);
  repin();
  expect(h.pane.scrollTop).toBe(900);
  expect(h.controller.following).toBe(false);
  h.detach();
});
