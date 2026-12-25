import { expect, it } from "vitest";
import type { PluginManager } from "../../plugins/manager";
import { CLAUDE_PLUGIN, claudePluginSwitch } from "./plugin-switch";

it("turns off again what is still being turned on", async () => {
  let enabled = false;
  let busy = false;
  const finish: (() => void)[] = [];
  const listeners = new Set<() => void>();
  const plugin = claudePluginSwitch({
    snapshot: () => ({
      busy,
      configuration: {
        status: "ready",
        catalog: { plugins: [{ manifest: { id: CLAUDE_PLUGIN }, enabled }] },
      },
    }),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    async change(action: string) {
      if (busy) return false;
      busy = true;
      await new Promise<void>((done) => finish.push(done));
      enabled = action === "enable";
      busy = false;
      for (const listener of [...listeners]) listener();
      return true;
    },
  } as unknown as PluginManager);
  const next = async () => {
    await expect.poll(() => finish.length).toBe(1);
    finish.pop()?.();
  };
  const on = plugin.set(true);
  await expect.poll(() => finish.length).toBe(1);
  // Cancel, while the list still says it is off.
  const off = plugin.set(false);
  await next();
  await on;
  await next();
  expect(await off).toBe(true);
  expect(plugin.enabled()).toBe(false);
});
