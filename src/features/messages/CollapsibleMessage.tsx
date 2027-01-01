import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { Button } from "../../shared/design-system/ui/Button";
import styles from "./CollapsibleMessage.module.css";

/** A long preview can shrink above the viewport when the reader folds it.
 * Chat manages its own scroll position. Never scroll on initial mount. */
export function useScrollOnFold(
  body: RefObject<HTMLElement | null>,
  expanded: boolean,
  enabled: boolean,
) {
  const wasExpanded = useRef(expanded);
  useLayoutEffect(() => {
    if (enabled && wasExpanded.current && !expanded)
      body.current?.scrollIntoView({ block: "nearest" });
    wasExpanded.current = expanded;
  }, [body, enabled, expanded]);
}

/** A long message stays a few lines until opened. Collapses by rendered
 * height, so wrapped prose and code follow the same limit. */
export function CollapsibleMessage({
  children,
  compact = false,
  scrollOnFold = false,
  expandLabel = "Show full message",
}: {
  children: ReactNode;
  compact?: boolean;
  scrollOnFold?: boolean;
  expandLabel?: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const id = useId();
  const body = useRef<HTMLDivElement>(null);
  useScrollOnFold(body, expanded, scrollOnFold);
  // Only the folded body can overflow. Keep its last measurement while open
  // so folding doesn't unmount the focused button before we measure again.
  useLayoutEffect(() => {
    const node = body.current;
    if (!node || expanded) return;
    const check = () => setOverflows(node.scrollHeight > node.clientHeight + 1);
    check();
    const observer = new ResizeObserver(check);
    observer.observe(node);
    return () => observer.disconnect();
  }, [expanded]);
  return (
    <>
      <div
        id={id}
        ref={body}
        className={styles.body}
        data-compact={compact || undefined}
        data-expanded={expanded || undefined}
        data-overflows={overflows || undefined}
        onFocusCapture={(event) => {
          // A mouse press focuses a link before release. Keep it under the pointer.
          if (overflows && event.target.matches(":focus-visible"))
            setExpanded(true);
        }}
      >
        {children}
      </div>
      {overflows && (
        <Button
          size="inline"
          variant="subtle"
          aria-expanded={expanded}
          aria-controls={id}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "Show less" : expandLabel}
        </Button>
      )}
    </>
  );
}
