import { useState, type ReactNode } from "react";
import styles from "./Messages.module.css";

/** Retain the last preview for collapse; context semantics clear immediately. */
export function ComposerContext({ children }: { children: ReactNode }) {
  const open = !!children;
  const [lastContext, setLastContext] = useState(children);
  if (open && children !== lastContext) setLastContext(children);
  return (
    <div
      className={styles.composerReplySlot}
      data-open={open || undefined}
      inert={!open}
      aria-hidden={!open || undefined}
    >
      <div className={styles.composerReplyClip}>
        <div className={styles.composerReplyContent}>
          {open ? children : lastContext}
        </div>
      </div>
    </div>
  );
}
