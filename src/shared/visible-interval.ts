/**
 * Runs a check on an interval while the window is visible. A hidden window
 * runs none; on return, one that came due meanwhile runs at once.
 */
export function visibleInterval(run: () => void, ms: number): () => void {
  let last = Date.now();
  let timer: ReturnType<typeof setInterval> | undefined;
  const tick = () => {
    last = Date.now();
    run();
  };
  const update = () => {
    clearInterval(timer);
    timer = undefined;
    if (document.visibilityState === "hidden") return;
    if (Date.now() - last >= ms) tick();
    timer = setInterval(tick, ms);
  };
  update();
  document.addEventListener("visibilitychange", update);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", update);
  };
}
