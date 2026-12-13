// The welcome screen's motion: its WebGL wordmark and its bees. A view
// transition snapshots the page while both are drawing every frame; without a
// GPU that froze the window, so the transition pauses them first, and skips
// itself once this window has shown it draws in software or too slowly.

let paused = false;
let slow = false;
const listeners = new Set<() => void>();

/** Whether the wordmark and bees should stop drawing for now. */
export const onboardingMotionPaused = () => paused;

export function subscribeOnboardingMotion(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Stops (or restarts) the wordmark and bees. Listeners run synchronously,
 * so their frames are cancelled before this returns. */
export function pauseOnboardingMotion(next: boolean) {
  if (paused === next) return;
  paused = next;
  for (const listener of [...listeners]) listener();
}

/** Rendering here is software or too slow for a view transition. */
export const slowGraphics = () => slow;

export function reportSlowGraphics() {
  slow = true;
}

const SOFTWARE_RENDERER = /llvmpipe|softpipe|swiftshader|swrast|software/i;

/** Whether `gl` names a software renderer rather than a GPU. */
export function softwareWebGL(gl: WebGLRenderingContext) {
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  const renderer = info
    ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL) ?? "")
    : "";
  return SOFTWARE_RENDERER.test(renderer);
}

/** Counts long frames; after a few, reports slow graphics. A frame after a
 * pause or a hidden window isn't counted (its `previous` is 0). */
export function frameWatch(limit = 5, longMs = 66) {
  let long = 0;
  let smooth = 0;
  return (previous: number, now: number) => {
    if (slow || !previous) return;
    if (now - previous < longMs) {
      // Two seconds of smooth frames forget an occasional hitch.
      if (++smooth >= 120) long = smooth = 0;
      return;
    }
    smooth = 0;
    if (++long >= limit) reportSlowGraphics();
  };
}

/** For tests: forget what this window has seen. */
export function resetOnboardingMotion() {
  paused = false;
  slow = false;
  listeners.clear();
}
