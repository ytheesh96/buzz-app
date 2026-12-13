import type { ReactNode } from "react";
import styles from "./Messages.module.css";

/** In a view, the composer sits in a dock that sheets opened from its rows
 * are drawn inside, around it; elsewhere it stands alone. */
export function ComposerDockSlot({
  dockRef,
  children,
}: {
  dockRef: ((element: HTMLElement | null) => void) | undefined;
  children: ReactNode;
}) {
  return dockRef ? (
    <div ref={dockRef} className={styles.composerDock} data-composer-dock="">
      {children}
    </div>
  ) : (
    children
  );
}
