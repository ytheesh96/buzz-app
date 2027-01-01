import { useSyncExternalStore } from "react";

const query = "(prefers-reduced-motion: reduce)";

function subscribe(onChange: () => void) {
  const media = window.matchMedia?.(query);
  media?.addEventListener("change", onChange);
  return () => media?.removeEventListener("change", onChange);
}

const matches = () => !!window.matchMedia?.(query).matches;

/** The system's reduced-motion setting, followed live while mounted. Motion's
 * `useReducedMotion` only reads it at first render. */
export function usePrefersReducedMotion() {
  // Markup rendered without a window (static export) stays still.
  return useSyncExternalStore(subscribe, matches, () => true);
}
