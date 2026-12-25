// Which other Claude window is open; the turn-on window has its own store.
import { useSyncExternalStore } from "react";

export type ClaudeWindow = "turn-off" | "create-agent" | undefined;

let shown: ClaudeWindow;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export function showClaudeWindow(next: ClaudeWindow) {
  shown = next;
  for (const listener of listeners) listener();
}
export const openTurnOff = () => showClaudeWindow("turn-off");
export const useClaudeWindow = () =>
  useSyncExternalStore(
    subscribe,
    () => shown,
    () => shown,
  );
