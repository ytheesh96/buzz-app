import { useEffect, useRef } from "react";
import { AppView } from "./view";
import styles from "./MiniApp.module.css";

type Attach = (
  make: (send: (line: string) => void) => AppView,
) => (() => void) | undefined;

/** Where the running app is painted, as large as its container makes it. */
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
      (send) =>
        new AppView(node, send, "Mini app. Shift+Escape leaves it.", (height) =>
          latest.current?.(height),
        ),
    );
  }, [attach]);
  return <div ref={place} className={styles.place} />;
}
