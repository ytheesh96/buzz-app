/**
 * Time between two pictures of a mark that moves for as long as an agent works.
 *
 * WebKit on Linux composites the whole window again for every frame of a smooth
 * opacity or transform animation, however small the element. An animation in
 * steps makes it do that only when a step changes something.
 */
export const STEP_MS = 200;

/** Moves a running animation onto the steps that every mark on the page shares,
 * so that several marks change in the same picture. It never calls `play()`:
 * after that, a CSS animation no longer rests while the window is unseen. */
export function shareSteps(animation: Animation) {
  if (animation.playState !== "running") return;
  const now = document.timeline?.currentTime;
  if (typeof now !== "number") return;
  const at = Number(animation.currentTime ?? 0);
  animation.startTime = Math.floor((now - at) / STEP_MS) * STEP_MS;
}
