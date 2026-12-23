import { useLayoutEffect, useRef } from "react";
import { shareSteps } from "../stepMotion";
import styles from "./ShimmerText.module.css";

/** Live-work text glow. The caller decides when work is live; text stays readable and unchanged for assistive tech. */
export function ShimmerText({
  active = true,
  children,
}: {
  active?: boolean;
  children: string;
}) {
  const root = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (!active) return;
    for (const glow of root.current?.getAnimations?.({ subtree: true }) ?? [])
      shareSteps(glow);
  }, [active]);
  return (
    <span ref={root} className={styles.text} data-text={children}>
      <span className={styles.label} data-active={active || undefined}>
        {children}
      </span>
    </span>
  );
}
