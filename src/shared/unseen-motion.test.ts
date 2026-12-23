// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stopMotionWhileUnseen } from "./unseen-motion";

const playing = new Set<HTMLMediaElement>();
let visibility: DocumentVisibilityState;
let tell: (unseen: boolean) => void;
let stop: () => void;

beforeEach(() => {
  visibility = "visible";
  playing.clear();
  vi.spyOn(document, "visibilityState", "get").mockImplementation(
    () => visibility,
  );
  const media = HTMLMediaElement.prototype;
  vi.spyOn(media, "paused", "get").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    return !playing.has(this);
  });
  vi.spyOn(media, "pause").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    playing.delete(this);
  });
  vi.spyOn(media, "play").mockImplementation(async function (
    this: HTMLMediaElement,
  ) {
    playing.add(this);
    this.dispatchEvent(new Event("play"));
  });
  stop = stopMotionWhileUnseen(async (listener) => {
    tell = listener;
    return () => {};
  }, true);
});
afterEach(() => {
  stop();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function video(muted: boolean, start = true) {
  const element = document.createElement("video");
  element.muted = muted;
  document.body.append(element);
  if (start) void element.play();
  return element;
}
const hide = (state: DocumentVisibilityState) => {
  visibility = state;
  document.dispatchEvent(new Event("visibilitychange"));
};
const resting = () =>
  document.documentElement.hasAttribute("data-window-unseen");

it.each([
  ["the app reports it", () => tell(true), () => tell(false)],
  ["the page is hidden", () => hide("hidden"), () => hide("visible")],
])("stops moving things while unseen (%s), and only those", (_n, go, back) => {
  const avatars = [video(true), video(true), video(true)];
  const film = video(false);
  const still = video(true, false);
  expect(playing.size).toBe(4);
  go();
  // Someone may be listening to the one with sound.
  expect([...playing]).toEqual([film]);
  expect(resting()).toBe(true);

  // One that starts while unseen, and one whose message goes away.
  const late = video(true);
  expect(playing.has(late)).toBe(false);
  avatars[0]?.remove();

  back();
  expect(resting()).toBe(false);
  expect(playing).toEqual(new Set([film, avatars[1], avatars[2], late]));
  expect(playing.has(still)).toBe(false);
});

it("rests until both the app and the page say it is seen", () => {
  const avatar = video(true);
  tell(true);
  hide("hidden");
  tell(false);
  expect(playing.has(avatar)).toBe(false);
  hide("visible");
  expect(playing.has(avatar)).toBe(true);
});

it("leaves alone what was paused or given another source meanwhile", () => {
  const paused = video(true);
  const emptied = video(true);
  const again = video(true);
  tell(true);
  paused.pause();
  emptied.dispatchEvent(new Event("emptied"));
  // Paused by its owner, then started again: that is what it should do.
  again.pause();
  void again.play();
  expect(playing.size).toBe(0);
  tell(false);
  expect(playing).toEqual(new Set([again]));
  // From then on its own again.
  again.pause();
  tell(true);
  tell(false);
  expect(playing.size).toBe(0);
});
