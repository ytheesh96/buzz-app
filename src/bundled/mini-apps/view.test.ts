// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { AppView } from "./view";

vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    disconnect() {}
  },
);
vi.stubGlobal(
  "ImageData",
  class {
    data = new Uint8ClampedArray(4);
  },
);
vi.stubGlobal("buzzFrameCopy", () => true);
// jsdom has no layout.
HTMLElement.prototype.checkVisibility = () => true;
vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);

let views: AppView[] = [];
afterEach(() => {
  for (const view of views) view.destroy();
  views = [];
  vi.useRealTimers();
});

/** A view in a place of `w` x `h` CSS pixels, on a screen of `density`. */
function viewOf(w: number, h: number, density: number, viewer = false) {
  vi.useFakeTimers();
  vi.stubGlobal("devicePixelRatio", density);
  const place = document.createElement("div");
  const room = { w, h, y: 0 };
  place.getBoundingClientRect = () => new DOMRect(0, room.y, room.w, room.h);
  Object.defineProperty(place, "clientWidth", { get: () => room.w });
  Object.defineProperty(place, "clientHeight", { get: () => room.h });
  const said: string[] = [];
  const view = new AppView(
    7,
    place,
    (line) => said.push(line),
    "app",
    undefined,
    viewer,
  );
  views.push(view);
  const { canvas } = view;
  // Where the canvas is, as large as its style makes it.
  canvas.getBoundingClientRect = () => new DOMRect(100, 50, 0, 0);
  return {
    view,
    room,
    said,
    shows: () => [canvas.style.width, canvas.style.height],
    frame: (w: number, h: number) =>
      view.hear({ kind: "frame", w, h, x: 0, y: 0, dw: w, dh: h }),
  };
}

// In a window, back in the message, or after another channel, the picture is as
// large as before, so nothing but `resume` sets how large it looks.
it.each([
  [1, 1],
  [1.5, 2],
  [2, 2],
])("shows a moved app at its own size at %sx", (density, scale) => {
  const { view, said, shows, frame } = viewOf(640, 300, density);
  view.resume(640 * scale, 300 * scale);
  expect(said).toContain(`size 640 300 ${scale}`);
  expect(shows()).toEqual(["640px", "300px"]);
  frame(640 * scale, 300 * scale);
  expect(shows()).toEqual(["640px", "300px"]);
  // What shows at 639, 299 is there for the app too.
  view.canvas.dispatchEvent(
    new MouseEvent("pointermove", { clientX: 739, clientY: 349 }),
  );
  expect(said.at(-1)).toBe("move 639.0 299.0");
});

it.each([
  [1, 1],
  [1.5, 2],
  [2, 2],
])("shows it right in a place of another width at %sx", (density, scale) => {
  // From a wide window into a narrow message, and the other way.
  for (const [from, to] of [
    [800, 320],
    [600, 640],
  ] as const) {
    const { view, shows, frame } = viewOf(to, 300, density);
    view.resume(from * scale, 300 * scale);
    frame(to * scale, 300 * scale);
    expect(shows()).toEqual([`${to}px`, "300px"]);
  }
});

it("corrects a picture that came before its place had a width", () => {
  const { view, room, shows, frame } = viewOf(0, 0, 2);
  view.resume(1280, 600);
  expect(shows()).toEqual(["640px", "300px"]);
  Object.assign(room, { w: 640, h: 300 });
  vi.advanceTimersByTime(250);
  frame(1280, 600);
  expect(shows()).toEqual(["640px", "300px"]);
});

// A side over 3200 device pixels ends the app.
it.each([
  [560, 2],
  [690, 2],
  [690, 1],
])("fits an app from %s px at %sx in a wide window at 1x", (from, scale) => {
  const { view, said, shows, frame } = viewOf(2000, 640, 1);
  view.resume(from * scale, 300 * scale);
  // The app is slow to draw at its new size.
  vi.advanceTimersByTime(500);
  const sizes = () => said.filter((line) => line.startsWith("size "));
  expect(sizes()).toEqual(["size 1600 640 1"]);
  frame(1600 * scale, 640 * scale);
  vi.advanceTimersByTime(250);
  // One that draws at 1x has room for the whole window.
  const width = scale === 1 ? 2000 : 1600;
  expect(sizes().at(-1)).toBe(`size ${width} 640 1`);
  frame(width * scale, 640 * scale);
  expect(shows()).toEqual([`${width}px`, "640px"]);
});

it("draws only while some of it is in view", () => {
  const { view, room, said, frame } = viewOf(640, 300, 1);
  view.resume(640, 300);
  const asked = () => said.filter((line) => line === "go").length;
  room.y = -301;
  vi.advanceTimersByTime(250);
  expect(said.at(-1)).toBe("hide");
  const before = asked();
  frame(640, 300);
  vi.advanceTimersByTime(1000);
  expect(asked()).toBe(before);
  room.y = -299;
  vi.advanceTimersByTime(250);
  expect(said).toContain("show");
  expect(asked()).toBe(before + 1);
});

it("hands on the keyboard only from an app that has it", () => {
  const { view } = viewOf(640, 300, 1);
  const [message, button] = ["textarea", "button"].map((kind) => {
    const node = document.createElement(kind);
    Object.defineProperty(node, "offsetParent", { get: () => document.body });
    return node;
  }) as [HTMLElement, HTMLElement];
  Object.defineProperty(view.keys, "offsetParent", {
    get: () => document.body,
  });
  document.body.append(message, view.keys, button);
  message.focus();
  view.hear({ kind: "out", forward: true });
  expect(document.activeElement).toBe(message);
  view.keys.focus();
  view.hear({ kind: "out", forward: true });
  expect(document.activeElement).toBe(button);
  message.remove();
  button.remove();
});

it("keeps its size when the screen's density changes", () => {
  const { view, room, said, shows, frame } = viewOf(640, 300, 2);
  view.resume(1280, 600);
  vi.stubGlobal("devicePixelRatio", 1);
  vi.advanceTimersByTime(250);
  expect(said).toContain("size 640 300 1");
  // The app may go on at the old density, or follow.
  frame(1280, 600);
  expect(shows()).toEqual(["640px", "300px"]);
  // In a larger place it must still fit the memory it is drawn in.
  Object.assign(room, { w: 2000, h: 700 });
  vi.advanceTimersByTime(250);
  expect(said).toContain("size 1600 700 1");
  frame(3200, 1400);
  expect(shows()).toEqual(["1600px", "700px"]);
  frame(1600, 700);
  expect(shows()).toEqual(["1600px", "700px"]);
  vi.stubGlobal("devicePixelRatio", 2);
  vi.advanceTimersByTime(250);
  frame(1600, 700);
  expect(shows()).toEqual(["1600px", "700px"]);
});

it.each([
  [1, "size 1500 900 1"],
  [2, "size 1500 900 2"],
])("has the whole viewer at %sx, as sharp as the screen", (density, size) => {
  const { view, said } = viewOf(1500, 900, density);
  view.resume(640 * density, 300 * density);
  expect(said).toContain(size);
});

it("never asks for a larger picture than there is memory for", () => {
  const { view, said } = viewOf(1600, 1400, 2);
  view.resume(0, 0);
  expect(said).toContain("size 1600 1000 2");
});

it("lets go of keys and buttons when it is taken away while they are held", () => {
  const { view, said } = viewOf(640, 300, 1);
  document.body.append(view.keys);
  view.keys.focus();
  view.keys.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyW" }));
  view.canvas.setPointerCapture = () => {};
  view.canvas.dispatchEvent(new MouseEvent("pointerdown", { button: 0 }));
  // As React does it: out of the page first.
  view.keys.remove();
  const from = said.length;
  view.destroy();
  expect(said.slice(from)).toEqual([
    "key 17 0 0",
    "blur",
    "button 272 0",
    "out",
  ]);
});

it("scrolls back at once after its end, but not while a list is moving", () => {
  for (const [overflow, viewer, turns] of [
    ["visible", false, 3],
    ["auto", false, 0],
    // The viewer over Buzz, in a narrow window.
    ["auto", true, 3],
  ] as const) {
    const { view, said } = viewOf(700, 900, 1, viewer);
    const list = document.createElement("div");
    list.style.overflowY = overflow;
    list.append(view.canvas.parentElement as HTMLElement);
    const wheel = (deltaY: number) => {
      vi.advanceTimersByTime(16);
      view.canvas.dispatchEvent(new WheelEvent("wheel", { deltaY }));
    };
    // Only up from here.
    view.hear({ kind: "reach", sides: 1 });
    wheel(10);
    for (let i = 0; i < 3; i++) wheel(-10);
    const scrolled = said.filter((line) => line.startsWith("wheel "));
    expect(scrolled).toHaveLength(turns);
  }
});

it("keeps the message's picture at its own size as it opens large", () => {
  // 1376 device pixels would also be about right for 1198 at 1x.
  const { view, shows, frame } = viewOf(1198, 670, 2);
  view.resume(1376, 424, 2);
  expect(shows()).toEqual(["688px", "212px"]);
  frame(1376, 424);
  expect(shows()).toEqual(["688px", "212px"]);
  frame(2396, 1340);
  expect(shows()).toEqual(["1198px", "670px"]);
});
