// The model new Claude agents start on, chosen in Settings → Claude and kept on
// this device; "" follows Claude's own recommendation.
import { useSyncExternalStore } from "react";

const KEY = "local.buzz-host.claude.new-agent-model.v1";
const listeners = new Set<() => void>();

export function newAgentModel(): string {
  try {
    return localStorage.getItem(KEY) ?? "";
  } catch {
    return "";
  }
}

export function setNewAgentModel(model: string) {
  try {
    if (model) localStorage.setItem(KEY, model);
    else localStorage.removeItem(KEY);
  } catch {
    // It stays on the recommended model.
  }
  for (const listener of listeners) listener();
}

export const useNewAgentModel = () =>
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    newAgentModel,
    newAgentModel,
  );
