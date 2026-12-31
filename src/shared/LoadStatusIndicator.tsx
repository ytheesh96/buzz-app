import {
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type Ref,
  type RefObject,
} from "react";
import {
  ArrowClockwiseIcon,
  CircleNotchIcon,
  WarningCircleIcon,
} from "./design-system/icons";
import { Button } from "./design-system/ui/Button";
import { IconButton } from "./design-system/ui/IconButton";
import {
  PopoverPopup,
  PopoverRoot,
  PopoverTrigger,
} from "./design-system/ui/Popover";
import styles from "./LoadStatusIndicator.module.css";

const noHoverQuery = "(hover: none)";
function subscribeNoHover(listener: () => void) {
  const media =
    typeof window !== "undefined" ? window.matchMedia?.(noHoverQuery) : null;
  media?.addEventListener("change", listener);
  return () => media?.removeEventListener("change", listener);
}
const readNoHover = () =>
  typeof window !== "undefined" && !!window.matchMedia?.(noHoverQuery).matches;

export type LoadStatusIndicatorProps = {
  state: "error" | "reconnecting" | "idle";
  /** Accessible button label, such as "Retry thread" or "Refresh". */
  label: string;
  /** Tooltip on hover devices, announced to screen readers, and shown as text
   * on no-hover devices or when `onRetry` is omitted. */
  reason: string;
  pending?: boolean | undefined;
  /** Omit when retrying cannot fix the failure (for example, a deleted target). */
  onRetry?: (() => void) | undefined;
  /** When set, keeps a single inline icon on no-hover (touch) devices and opens
   * a compact popover with `reason` and Retry on tap, using this string as the
   * trigger and dialog accessible name (e.g. "Agent list problem"). */
  touchLabel?: string | undefined;
  /** Element to focus if this indicator unmounts while its control holds focus. */
  focusAfter?: RefObject<HTMLElement | null> | undefined;
  buttonRef?: Ref<HTMLButtonElement> | undefined;
  className?: string | undefined;
};

/** Compact inline indicator for reconnecting, idle refresh, and terminal load
 * failures. Mirrors Activity's toolbar icon pattern across hover and touch
 * devices without replacing the surrounding content. */
export function LoadStatusIndicator({
  state,
  label,
  reason,
  pending = false,
  onRetry,
  touchLabel,
  focusAfter,
  buttonRef,
  className,
}: LoadStatusIndicatorProps) {
  const noHover = useSyncExternalStore(
    subscribeNoHover,
    readNoHover,
    () => false,
  );
  const [detailsOpen, setDetailsOpen] = useState(false);
  const root = useRef<HTMLSpanElement | null>(null);
  const popup = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(
    () => () => {
      if (!focusAfter) return;
      const active = document.activeElement;
      if (
        active instanceof Node &&
        (!!root.current?.contains(active) || !!popup.current?.contains(active))
      )
        focusAfter.current?.focus();
    },
    [focusAfter],
  );
  const role =
    state === "error"
      ? "alert"
      : state === "reconnecting"
        ? "status"
        : undefined;
  const icon =
    state === "error" ? (
      <WarningCircleIcon aria-hidden="true" />
    ) : state === "reconnecting" ? (
      <CircleNotchIcon
        aria-hidden="true"
        className="motion-safe:animate-spin"
      />
    ) : (
      <ArrowClockwiseIcon aria-hidden="true" />
    );
  const rootClass = className
    ? `${styles.indicator} ${className}`
    : styles.indicator;
  const useTouchPopover = !!onRetry && !!touchLabel && noHover;
  return (
    <span ref={root} className={rootClass} {...(role ? { role } : {})}>
      {useTouchPopover ? (
        <>
          <span className="sr-only">{reason}</span>
          <PopoverRoot open={detailsOpen} onOpenChange={setDetailsOpen}>
            <PopoverTrigger
              render={
                <IconButton
                  ref={buttonRef}
                  size="xs"
                  variant={state === "error" ? "destructive" : "ghost"}
                  aria-label={touchLabel}
                  title={reason}
                  loading={pending}
                  icon={icon}
                />
              }
            />
            <PopoverPopup
              ref={popup}
              side="bottom"
              align="end"
              sideOffset={4}
              size="compact"
              aria-label={touchLabel}
            >
              <div className={styles.popover}>
                <p className="text-caption text-subtle">{reason}</p>
                <Button
                  variant="subtle"
                  size="sm"
                  type="button"
                  aria-label={label}
                  onClick={() => {
                    setDetailsOpen(false);
                    onRetry();
                  }}
                >
                  Retry
                </Button>
              </div>
            </PopoverPopup>
          </PopoverRoot>
        </>
      ) : onRetry ? (
        <>
          {state === "error" ? (
            <span className={`sr-only ${styles.text} text-caption text-subtle`}>
              {reason}
            </span>
          ) : state === "reconnecting" ? (
            <span className="sr-only">{reason}</span>
          ) : null}
          <IconButton
            ref={buttonRef}
            size="xs"
            variant={state === "error" ? "destructive" : "ghost"}
            aria-label={label}
            title={reason}
            loading={pending}
            icon={icon}
            onClick={onRetry}
          />
        </>
      ) : (
        <>
          <span className={styles.icon} aria-hidden="true">
            {state === "error" ? (
              <WarningCircleIcon size={16} aria-hidden="true" />
            ) : (
              icon
            )}
          </span>
          <span className="text-caption text-subtle">{reason}</span>
        </>
      )}
    </span>
  );
}
