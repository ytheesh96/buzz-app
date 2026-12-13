// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import {
  frameWatch,
  onboardingMotionPaused,
  resetOnboardingMotion,
  slowGraphics,
  subscribeOnboardingMotion,
} from "./onboarding-motion";
import { onboardingTransition } from "./onboarding-transition";

afterEach(() => {
  resetOnboardingMotion();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, "startViewTransition");
});

const motion = () => {
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({ matches: false })),
  );
  let resolve!: () => void;
  const finished = new Promise<void>((done) => {
    resolve = done;
  });
  const start = vi.fn((update: () => void) => {
    update();
    return { finished };
  });
  Object.defineProperty(document, "startViewTransition", {
    configurable: true,
    value: start,
  });
  return { start, finish: resolve };
};

it("stops the welcome's motion before the transition starts and restarts it after", async () => {
  const { start, finish } = motion();
  const seen: boolean[] = [];
  subscribeOnboardingMotion(() => seen.push(onboardingMotionPaused()));
  start.mockImplementationOnce((update) => {
    // Already paused when the snapshot is taken.
    expect(onboardingMotionPaused()).toBe(true);
    update();
    return { finished: Promise.resolve() };
  });
  const update = vi.fn();
  onboardingTransition(update);
  expect(update).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(onboardingMotionPaused()).toBe(false));
  expect(seen).toEqual([true, false]);
  finish();
});

it("skips the view transition once frames have been too slow", () => {
  const { start } = motion();
  const watch = frameWatch(3, 66);
  watch(0, 100); // the first frame after a start isn't counted
  watch(100, 200);
  watch(200, 300);
  expect(slowGraphics()).toBe(false);
  watch(300, 400);
  expect(slowGraphics()).toBe(true);
  const update = vi.fn();
  onboardingTransition(update);
  expect(update).toHaveBeenCalledOnce();
  expect(start).not.toHaveBeenCalled();
});

it("forgets an occasional long frame after a run of smooth ones", () => {
  const watch = frameWatch(2, 66);
  watch(1, 100);
  for (let t = 100; t < 100 + 121 * 16; t += 16) watch(t, t + 16);
  watch(5000, 5100);
  expect(slowGraphics()).toBe(false);
});
