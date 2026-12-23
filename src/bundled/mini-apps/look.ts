import { useSyncExternalStore } from "react";

const LOOK = ["data-color-mode", "data-accent", "data-color-level"];
const root = () => document.documentElement;

function subscribe(changed: () => void) {
  const watcher = new MutationObserver(changed);
  watcher.observe(root(), { attributeFilter: LOOK });
  return () => watcher.disconnect();
}

/** Changes whenever Buzz's colors do. */
export const useLook = () =>
  useSyncExternalStore(subscribe, () =>
    LOOK.map((name) => root().getAttribute(name)).join(" "),
  );
