import { useEffect, useRef } from "react";
import { AppView } from "./view";
import styles from "./MiniApp.module.css";

/** A view of app `id`, which hears the view's lines through `send`. */
export type MakeView = (id: number, send: (line: string) => void) => AppView;
type Attach = (make: MakeView) => (() => void) | undefined;

/** Where a running app is painted, as large as its container makes it. */
export function AppPlace({
  attach,
  painted,
}: {
  attach: Attach;
  /** After each picture, with its height. */
  painted?: (height: number) => void;
}) {
  const place = useRef<HTMLDivElement>(null);
  const latest = useRef(painted);
  latest.current = painted;
  useEffect(() => {
    const node = place.current;
    if (!node) return;
    return attach(
      (id, send) =>
        new AppView(
          id,
          node,
          send,
          "Mini app. Shift+Escape leaves it.",
          (height) => latest.current?.(height),
        ),
    );
  }, [attach]);
  return <div ref={place} className={styles.place} />;
}
