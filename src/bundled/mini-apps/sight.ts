/** What `node` scrolls in, if anything. */
export function listOf(node: HTMLElement) {
  let list = node.parentElement;
  while (list && !/auto|scroll/.test(getComputedStyle(list).overflowY))
    list = list.parentElement;
  return list;
}

/** How much of `node` the reader sees, in the list it scrolls in. */
export function sight(node: HTMLElement) {
  const list = listOf(node);
  const box = node.getBoundingClientRect();
  const frame = list?.getBoundingClientRect();
  const top = Math.max(0, frame?.top ?? 0);
  const bottom = Math.min(innerHeight, frame?.bottom ?? innerHeight);
  const seen =
    document.visibilityState === "visible" &&
    node.checkVisibility({ visibilityProperty: true })
      ? Math.max(0, Math.min(bottom, box.bottom) - Math.max(top, box.top))
      : 0;
  const atEnd =
    !!list && list.scrollHeight - list.scrollTop - list.clientHeight < 4;
  return {
    /** Any of it at all. */
    seen: seen > 0,
    top: box.top,
    /** At least half of it, or half of what fits. */
    mostly: seen > 0 && seen * 2 >= Math.min(box.height, bottom - top),
    /** What follows it is in view and what is above isn't, so another height
     * would push what is being read. At its end the list holds still itself. */
    cut: seen > 0 && box.top < top && box.bottom < bottom && !atEnd,
  };
}
