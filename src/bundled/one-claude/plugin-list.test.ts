import { expect, it, vi } from "vitest";
import type { PluginManager } from "../../plugins/manager";
import { keepPartsOn } from "./plugin-list";

it("turns a part back on once, and leaves everything else as it was", async () => {
  const listeners = new Set<() => void>();
  const plugins = [
    ["local.buzz-host", true, "bundled"],
    ["local.buzz-host.viewport", false, "bundled"],
    ["local.buzz-host.orchestrator", false, "external"],
    ["buzz.goose", false, "bundled"],
  ].map(([id, enabled, source]) => ({ enabled, source, manifest: { id } }));
  const change = vi.fn(async () => {});
  const manager = {
    snapshot: () => ({
      busy: false,
      configuration: { status: "ready", catalog: { plugins } },
    }),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    change,
  } as unknown as PluginManager;
  const stop = keepPartsOn(manager);
  await vi.waitFor(() => expect(change).toHaveBeenCalled());
  for (const listener of [...listeners]) listener();
  await Promise.resolve();
  expect(change.mock.calls).toEqual([["enable", "local.buzz-host.viewport"]]);
  stop();
  expect(listeners.size).toBe(0);
});
