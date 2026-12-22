// Rows a companion plugin (Orchestrator, Viewport) adds to a self-hosted
// agent's own tabs: "activity" above the agent's steps, "settings" in "What
// <agent> can do". They reach this registry through the shared client service,
// so a row comes and goes with its plugin, however late that loads.

const NONE = Object.freeze([]);

/** The registry: `add(slot, { id, order, component })` returns its remover. */
export function createPanelRows() {
  const slots = new Map();
  const listeners = new Set();
  const put = (slot, rows) => {
    slots.set(slot, Object.freeze(rows));
    for (const listener of [...listeners]) listener();
  };
  return Object.freeze({
    add(slot, row) {
      put(
        slot,
        [...(slots.get(slot) ?? NONE), row].sort((a, b) => a.order - b.order),
      );
      return () =>
        put(
          slot,
          (slots.get(slot) ?? NONE).filter((other) => other !== row),
        );
    },
    snapshot: (slot) => slots.get(slot) ?? NONE,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
}

/** The rows of one slot now, for a tab to draw. */
export function usePanelRows(React, rows, slot) {
  const read = () => rows?.snapshot(slot) ?? NONE;
  return React.useSyncExternalStore(
    rows?.subscribe ?? (() => () => {}),
    read,
    read,
  );
}
