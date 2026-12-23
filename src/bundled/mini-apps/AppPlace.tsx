import { useLayoutEffect, useRef } from "react";
import { AppView } from "./view";
import styles from "./MiniApp.module.css";

/** A view of app `id`, which hears the view's lines through `send`. */
export type MakeView = (id: number, send: (line: string) => void) => AppView;
type Attach = (make: MakeView) => (() => void) | undefined;

/** Where a running app is painted, as large as its container makes it. */
export function AppPlace({
  attach,
  painted,
  viewer = false,
}: {
  attach: Attach;
  /** After each picture, with its height. */
  painted?: (height: number) => void;
  /** In the viewer over Buzz: it gets the keyboard, and Escape is Buzz's. */
  viewer?: boolean;
}) {
  const place = useRef<HTMLDivElement>(null);
  const latest = useRef(painted);
  latest.current = painted;
  // Before the browser paints, so no frame is without a picture.
  useLayoutEffect(() => {
    const node = place.current;
    if (!node) return;
    let keys: HTMLElement | undefined;
    const release = attach((id, send) => {
      const view = new AppView(
        id,
        node,
        send,
        viewer
          ? "Mini app. Escape closes it."
          : "Mini app. Shift+Escape leaves it.",
        (height) => latest.current?.(height),
        viewer,
      );
      keys = view.keys;
      return view;
    });
    // After the viewer, which takes the focus as it opens.
    const later = viewer
      ? setTimeout(() => keys?.focus({ preventScroll: true }))
      : undefined;
    return () => {
      clearTimeout(later);
      release?.();
    };
  }, [attach, viewer]);
  return <div ref={place} className={styles.place} />;
}
